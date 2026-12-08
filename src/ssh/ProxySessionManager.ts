import { randomUUID } from 'node:crypto';
import type { Client } from 'ssh2';
import type { ServerConfig } from '../config/schema';
import type { PortForwardChannel, PortForwardClient } from './LocalPortForward';
import { DynamicSocksProxy } from './DynamicSocksProxy';
import type { SshConnectionHandle } from './SshConnectionConfig';

const DEFAULT_SCALE_UP_THRESHOLD = 6;
const DEFAULT_EXTRA_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 15_000;

export interface ProxyConnection {
  client: Client;
  handle: SshConnectionHandle;
  /** Set when keyboard-interactive (2FA) fired so the pool avoids re-prompting. */
  usedKeyboardInteractive?: boolean;
}

export interface ActiveProxySession {
  id: string;
  serverId: string;
  serverLabel: string;
  localPort: number;
  startedAt: number;
}

interface PooledConnectionItem {
  connection: ProxyConnection;
  activeStreams: number;
  onDisconnected: () => void;
}

interface ManagedProxy extends ActiveProxySession {
  server: ServerConfig;
  generation: number;
  proxy: { start(): Promise<number>; stop(): Promise<void> };
  pool: PooledConnectionItem[];
  usedKeyboardInteractive: boolean;
  warmingCount: number;
  totalActiveStreams: number;
  lastActivityAt: number;
  closed: boolean;
}

export interface ProxySessionManagerOptions {
  createConnection(server: ServerConfig, context?: { background?: boolean }): Promise<ProxyConnection>;
  createProxy?(client: PortForwardClient): {
    start(): Promise<number>;
    stop(): Promise<void>;
  };
  /**
   * Maximum number of parallel SSH connections opened per proxy session when the server
   * connects directly without 2FA (`keyboard-interactive`) or jump hosts. Starts at 1 and
   * scales up elastically as concurrent browser streams exceed `scaleUpThreshold`.
   */
  poolSize?: number;
  /** Concurrent stream threshold per connection step before scaling out (default: 6). */
  scaleUpThreshold?: number;
  /** Idle duration before extra pooled connections (>1) scale back down (default: 60s). */
  extraIdleTimeoutMs?: number;
  /** Idle duration before a completely idle proxy session auto-closes (0 disables; default: 5m). */
  idleSessionTimeoutMs?: number | (() => number);
  /** Sweep interval for scale-in / idle session eviction. */
  idleCheckIntervalMs?: number;
  onChange?(): void;
  notify?(message: string): void;
}

/**
 * Owns active SOCKS5/HTTP proxy sessions per SSH server. Starts with 1 low-profile SSH
 * connection, elastically scales out up to `poolSize` under high browser concurrency, and
 * reclaims extra connections or completely idle sessions automatically.
 */
export class ProxySessionManager {
  private readonly sessions = new Map<string, ManagedProxy>();
  private readonly pending = new Map<string, Promise<ActiveProxySession>>();
  private readonly serverGenerations = new Map<string, number>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  constructor(private readonly options: ProxySessionManagerOptions) {}

  async getOrCreate(server: ServerConfig): Promise<ActiveProxySession> {
    if (this.disposed) {
      throw new Error('ProxySessionManager has been disposed.');
    }
    const existing = this.findByServerId(server.id);
    if (existing) {
      existing.lastActivityAt = Date.now();
      return snapshot(existing);
    }
    const inflight = this.pending.get(server.id);
    if (inflight) {
      return inflight;
    }

    const generation = this.serverGenerations.get(server.id) ?? 0;
    const creating = this.createSession(server, generation).finally(() => {
      if (this.pending.get(server.id) === creating) {
        this.pending.delete(server.id);
      }
    });
    this.pending.set(server.id, creating);
    return creating;
  }

  list(serverId?: string): ActiveProxySession[] {
    return [...this.sessions.values()]
      .filter((entry) => serverId === undefined || entry.serverId === serverId)
      .map(snapshot);
  }

  get(id: string): ActiveProxySession | undefined {
    const entry = this.sessions.get(id);
    return entry ? snapshot(entry) : undefined;
  }

  /** Exposed for diagnostics and tests to observe elastic pool scale-out / scale-in. */
  poolSizeFor(id: string): number {
    return this.sessions.get(id)?.pool.length ?? 0;
  }

  async stop(id: string): Promise<boolean> {
    const entry = this.sessions.get(id);
    if (!entry) {
      return false;
    }
    entry.closed = true;
    this.sessions.delete(id);
    if (this.sessions.size === 0) {
      this.stopIdleTimer();
    }
    this.options.onChange?.();

    const items = entry.pool.splice(0);
    for (const item of items) {
      item.connection.client.off('close', item.onDisconnected);
      item.connection.client.off('error', item.onDisconnected);
    }
    try {
      await entry.proxy.stop();
    } finally {
      for (const item of items) {
        item.connection.client.end();
        item.connection.handle.dispose();
      }
    }
    return true;
  }

  async stopServer(serverId: string): Promise<void> {
    this.serverGenerations.set(serverId, (this.serverGenerations.get(serverId) ?? 0) + 1);
    this.pending.delete(serverId);
    for (const entry of [...this.sessions.values()]) {
      if (entry.serverId === serverId) {
        await this.stop(entry.id);
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.pending.clear();
    this.stopIdleTimer();
    for (const entry of [...this.sessions.values()]) {
      await this.stop(entry.id);
    }
  }

  private isCancelled(serverId: string, generation: number): boolean {
    return this.disposed || (this.serverGenerations.get(serverId) ?? 0) !== generation;
  }

  private findByServerId(serverId: string): ManagedProxy | undefined {
    for (const entry of this.sessions.values()) {
      if (entry.serverId === serverId) {
        return entry;
      }
    }
    return undefined;
  }

  private async createSession(server: ServerConfig, generation: number): Promise<ActiveProxySession> {
    const primaryConnection = await this.options.createConnection(server);
    if (this.isCancelled(server.id, generation)) {
      primaryConnection.client.end();
      primaryConnection.handle.dispose();
      throw new Error('Proxy session start was cancelled.');
    }

    const id = randomUUID();
    const entry: ManagedProxy = {
      id,
      serverId: server.id,
      serverLabel: server.label,
      server,
      generation,
      localPort: 0,
      startedAt: Date.now(),
      proxy: undefined as never,
      pool: [],
      usedKeyboardInteractive: Boolean(primaryConnection.usedKeyboardInteractive),
      warmingCount: 0,
      totalActiveStreams: 0,
      lastActivityAt: Date.now(),
      closed: false
    };

    const forwardClient = this.createElasticForwardClient(entry);
    const proxy = (this.options.createProxy ?? ((client) => new DynamicSocksProxy(client)))(forwardClient);
    entry.proxy = proxy;
    this.attachPooledConnection(entry, primaryConnection);

    let localPort: number;
    try {
      localPort = await proxy.start();
    } catch (error) {
      entry.closed = true;
      const items = entry.pool.splice(0);
      for (const item of items) {
        item.connection.client.off('close', item.onDisconnected);
        item.connection.client.off('error', item.onDisconnected);
        item.connection.client.end();
        item.connection.handle.dispose();
      }
      throw error;
    }

    if (this.isCancelled(server.id, generation)) {
      entry.closed = true;
      const items = entry.pool.splice(0);
      for (const item of items) {
        item.connection.client.off('close', item.onDisconnected);
        item.connection.client.off('error', item.onDisconnected);
      }
      try {
        await proxy.stop();
      } finally {
        for (const item of items) {
          item.connection.client.end();
          item.connection.handle.dispose();
        }
      }
      throw new Error('Proxy session start was cancelled.');
    }

    entry.localPort = localPort;
    entry.lastActivityAt = Date.now();
    this.sessions.set(id, entry);
    this.ensureIdleTimer();
    this.options.onChange?.();
    return snapshot(entry);
  }

  private createElasticForwardClient(entry: ManagedProxy): PortForwardClient {
    let cursor = 0;
    const maxPoolSize = Math.max(1, Math.floor(this.options.poolSize ?? 1));
    const threshold = Math.max(1, Math.floor(this.options.scaleUpThreshold ?? DEFAULT_SCALE_UP_THRESHOLD));

    return {
      forwardOut: (
        srcIP: string,
        srcPort: number,
        dstIP: string,
        dstPort: number,
        callback: (error: Error | undefined, channel: PortForwardChannel) => void
      ): void => {
        if (entry.closed || entry.pool.length === 0) {
          callback(new Error('No active SSH proxy connections available.'), undefined as never);
          return;
        }

        entry.lastActivityAt = Date.now();
        entry.totalActiveStreams += 1;

        // Pick the least-loaded connection (tie-broken by rotating cursor).
        let chosenIndex = cursor % entry.pool.length;
        for (let offset = 1; offset < entry.pool.length; offset += 1) {
          const candidateIndex = (cursor + offset) % entry.pool.length;
          if (entry.pool[candidateIndex].activeStreams < entry.pool[chosenIndex].activeStreams) {
            chosenIndex = candidateIndex;
          }
        }
        cursor = (chosenIndex + 1) % Number.MAX_SAFE_INTEGER;
        const chosen = entry.pool[chosenIndex];
        chosen.activeStreams += 1;

        if (
          maxPoolSize > 1 &&
          !entry.server.jumpHostId &&
          !entry.usedKeyboardInteractive
        ) {
          const desired = Math.min(maxPoolSize, 1 + Math.floor(entry.totalActiveStreams / threshold));
          const currentOrWarming = entry.pool.length + entry.warmingCount;
          if (desired > currentOrWarming) {
            const needed = desired - currentOrWarming;
            for (let i = 0; i < needed; i += 1) {
              void this.warmExtraConnection(entry);
            }
          }
        }

        let released = false;
        const releaseStream = (): void => {
          if (released) {
            return;
          }
          released = true;
          chosen.activeStreams = Math.max(0, chosen.activeStreams - 1);
          entry.totalActiveStreams = Math.max(0, entry.totalActiveStreams - 1);
          entry.lastActivityAt = Date.now();
        };

        chosen.connection.client.forwardOut(srcIP, srcPort, dstIP, dstPort, (error, channel) => {
          if (error) {
            releaseStream();
            callback(error, channel);
            return;
          }
          if (channel && typeof channel.once === 'function') {
            channel.once('close', releaseStream);
            channel.once('error', releaseStream);
          } else {
            releaseStream();
          }
          callback(undefined, channel);
        });
      }
    };
  }

  private attachPooledConnection(entry: ManagedProxy, connection: ProxyConnection): void {
    const item: PooledConnectionItem = {
      connection,
      activeStreams: 0,
      onDisconnected: () => {
        if (entry.closed || !this.sessions.has(entry.id)) {
          return;
        }
        const index = entry.pool.indexOf(item);
        if (index === -1) {
          return;
        }
        entry.pool.splice(index, 1);
        connection.client.off('close', item.onDisconnected);
        connection.client.off('error', item.onDisconnected);
        connection.client.end();
        connection.handle.dispose();

        if (entry.pool.length > 0) {
          return;
        }
        void this.stop(entry.id).finally(() => {
          this.options.notify?.(
            `Web proxy 127.0.0.1:${entry.localPort} on ${entry.serverLabel} stopped because the SSH connection closed.`
          );
        });
      }
    };
    connection.client.on('close', item.onDisconnected);
    connection.client.on('error', item.onDisconnected);
    entry.pool.push(item);
  }

  private async warmExtraConnection(entry: ManagedProxy): Promise<void> {
    if (entry.closed || this.isCancelled(entry.serverId, entry.generation)) {
      return;
    }
    entry.warmingCount += 1;
    let extra: ProxyConnection;
    try {
      extra = await this.options.createConnection(entry.server, { background: true });
    } catch {
      entry.warmingCount = Math.max(0, entry.warmingCount - 1);
      return;
    }
    entry.warmingCount = Math.max(0, entry.warmingCount - 1);

    if (entry.closed || this.isCancelled(entry.serverId, entry.generation) || extra.usedKeyboardInteractive) {
      extra.client.end();
      extra.handle.dispose();
      return;
    }
    entry.lastActivityAt = Date.now();
    this.attachPooledConnection(entry, extra);
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer) {
      return;
    }
    const interval = this.resolveIdleCheckIntervalMs();
    this.idleTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, interval);
    this.idleTimer.unref?.();
  }

  private stopIdleTimer(): void {
    if (!this.idleTimer) {
      return;
    }
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }

  private resolveIdleCheckIntervalMs(): number {
    if (this.options.idleCheckIntervalMs !== undefined) {
      return Math.max(10, this.options.idleCheckIntervalMs);
    }
    const extraIdle = this.options.extraIdleTimeoutMs ?? DEFAULT_EXTRA_IDLE_TIMEOUT_MS;
    const sessionIdle = this.resolveIdleSessionTimeoutMs();
    const candidates = [DEFAULT_IDLE_CHECK_INTERVAL_MS, extraIdle];
    if (sessionIdle > 0) {
      candidates.push(sessionIdle);
    }
    return Math.max(10, Math.min(...candidates));
  }

  private resolveIdleSessionTimeoutMs(): number {
    const raw = this.options.idleSessionTimeoutMs;
    if (typeof raw === 'function') {
      return Math.max(0, raw());
    }
    if (typeof raw === 'number') {
      return Math.max(0, raw);
    }
    return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
  }

  private async reapIdleSessions(): Promise<void> {
    const now = Date.now();
    const extraIdleMs = Math.max(0, this.options.extraIdleTimeoutMs ?? DEFAULT_EXTRA_IDLE_TIMEOUT_MS);
    const sessionIdleMs = this.resolveIdleSessionTimeoutMs();

    for (const entry of [...this.sessions.values()]) {
      if (entry.closed) {
        continue;
      }
      const idleElapsed = now - entry.lastActivityAt;

      if (sessionIdleMs > 0 && entry.totalActiveStreams === 0 && idleElapsed >= sessionIdleMs) {
        const closed = await this.stop(entry.id);
        if (closed) {
          this.options.notify?.(
            `Web proxy 127.0.0.1:${entry.localPort} on ${entry.serverLabel} stopped after being idle.`
          );
        }
        continue;
      }

      if (entry.pool.length > 1 && idleElapsed >= extraIdleMs) {
        for (let i = entry.pool.length - 1; i >= 1; i -= 1) {
          const item = entry.pool[i];
          if (item.activeStreams === 0) {
            entry.pool.splice(i, 1);
            item.connection.client.off('close', item.onDisconnected);
            item.connection.client.off('error', item.onDisconnected);
            item.connection.client.end();
            item.connection.handle.dispose();
          }
        }
      }
    }
  }
}

function snapshot(entry: ManagedProxy): ActiveProxySession {
  return {
    id: entry.id,
    serverId: entry.serverId,
    serverLabel: entry.serverLabel,
    localPort: entry.localPort,
    startedAt: entry.startedAt
  };
}
