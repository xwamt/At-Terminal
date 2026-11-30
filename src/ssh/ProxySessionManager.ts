import { randomUUID } from 'node:crypto';
import type { Client } from 'ssh2';
import type { ServerConfig } from '../config/schema';
import type { PortForwardClient } from './LocalPortForward';
import { DynamicSocksProxy } from './DynamicSocksProxy';
import type { SshConnectionHandle } from './SshConnectionConfig';

export interface ProxyConnection {
  client: Client;
  handle: SshConnectionHandle;
}

export interface ActiveProxySession {
  id: string;
  serverId: string;
  serverLabel: string;
  localPort: number;
  startedAt: number;
}

interface ManagedProxy extends ActiveProxySession {
  proxy: { start(): Promise<number>; stop(): Promise<void> };
  connection: ProxyConnection;
  onDisconnected: () => void;
}

export interface ProxySessionManagerOptions {
  createConnection(server: ServerConfig): Promise<ProxyConnection>;
  createProxy?(client: PortForwardClient): {
    start(): Promise<number>;
    stop(): Promise<void>;
  };
  onChange?(): void;
  notify?(message: string): void;
}

/**
 * Owns active SOCKS5/HTTP proxy sessions per SSH server. Unlike `-L` port forwards,
 * one dynamic proxy serves any destination URL, so repeated launches against the same
 * server reuse its active session and deduplicate concurrent startups.
 */
export class ProxySessionManager {
  private readonly sessions = new Map<string, ManagedProxy>();
  private readonly pending = new Map<string, Promise<ActiveProxySession>>();
  private readonly serverGenerations = new Map<string, number>();
  private disposed = false;

  constructor(private readonly options: ProxySessionManagerOptions) {}

  async getOrCreate(server: ServerConfig): Promise<ActiveProxySession> {
    if (this.disposed) {
      throw new Error('ProxySessionManager has been disposed.');
    }
    const existing = this.findByServerId(server.id);
    if (existing) {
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

  async stop(id: string): Promise<boolean> {
    const entry = this.sessions.get(id);
    if (!entry) {
      return false;
    }
    this.sessions.delete(id);
    this.options.onChange?.();
    entry.connection.client.off('close', entry.onDisconnected);
    entry.connection.client.off('error', entry.onDisconnected);
    try {
      await entry.proxy.stop();
    } finally {
      entry.connection.client.end();
      entry.connection.handle.dispose();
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
    const connection = await this.options.createConnection(server);
    if (this.isCancelled(server.id, generation)) {
      connection.client.end();
      connection.handle.dispose();
      throw new Error('Proxy session start was cancelled.');
    }

    const proxy = (this.options.createProxy ?? ((client) => new DynamicSocksProxy(client)))(connection.client);
    let localPort: number;
    try {
      localPort = await proxy.start();
    } catch (error) {
      connection.client.end();
      connection.handle.dispose();
      throw error;
    }

    if (this.isCancelled(server.id, generation)) {
      try {
        await proxy.stop();
      } finally {
        connection.client.end();
        connection.handle.dispose();
      }
      throw new Error('Proxy session start was cancelled.');
    }

    const id = randomUUID();
    const entry: ManagedProxy = {
      id,
      serverId: server.id,
      serverLabel: server.label,
      localPort,
      startedAt: Date.now(),
      proxy,
      connection,
      onDisconnected: () => {
        if (!this.sessions.has(id)) {
          return;
        }
        void this.stop(id).finally(() => {
          this.options.notify?.(
            `Web proxy 127.0.0.1:${localPort} on ${server.label} stopped because the SSH connection closed.`
          );
        });
      }
    };
    connection.client.on('close', entry.onDisconnected);
    connection.client.on('error', entry.onDisconnected);
    this.sessions.set(id, entry);
    this.options.onChange?.();
    return snapshot(entry);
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
