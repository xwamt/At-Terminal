import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../../src/config/schema';
import { ProxySessionManager } from '../../src/ssh/ProxySessionManager';

class FakeClient extends EventEmitter {
  end = vi.fn();
  forwardOut = vi.fn();
}

function server(id = 'server-1'): ServerConfig {
  return {
    id,
    label: id,
    host: `${id}.example.com`,
    port: 22,
    username: 'deploy',
    authType: 'password',
    keepAliveInterval: 30,
    encoding: 'utf-8',
    createdAt: 1,
    updatedAt: 1
  };
}

function setup() {
  const clients: FakeClient[] = [];
  const stops: Array<ReturnType<typeof vi.fn>> = [];
  const disposes: Array<ReturnType<typeof vi.fn>> = [];
  let nextPort = 41000;
  const onChange = vi.fn();
  const notify = vi.fn();
  const createConnection = vi.fn(async () => {
    const client = new FakeClient();
    const dispose = vi.fn();
    clients.push(client);
    disposes.push(dispose);
    return {
      client: client as never,
      handle: { config: {}, dispose }
    };
  });
  const manager = new ProxySessionManager({
    createConnection,
    createProxy: () => {
      const stop = vi.fn(async () => undefined);
      stops.push(stop);
      return {
        start: async () => nextPort++,
        stop
      };
    },
    onChange,
    notify
  });
  return { manager, clients, stops, disposes, onChange, notify, createConnection };
}

describe('ProxySessionManager', () => {
  it('reuses the active proxy session for the same server and deduplicates concurrent starts', async () => {
    const { manager, createConnection, onChange } = setup();

    const [first, second] = await Promise.all([
      manager.getOrCreate(server('s1')),
      manager.getOrCreate(server('s1'))
    ]);

    expect(first).toEqual(second);
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(manager.list()).toHaveLength(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    await manager.dispose();
  });

  it('stops a proxy session and tears down its SSH client and handle', async () => {
    const { manager, clients, stops, disposes, onChange } = setup();
    const session = await manager.getOrCreate(server('s1'));

    const stopped = await manager.stop(session.id);

    expect(stopped).toBe(true);
    expect(manager.list()).toHaveLength(0);
    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(disposes[0]).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('cleans up and notifies when the underlying SSH connection closes', async () => {
    const { manager, clients, notify } = setup();
    const session = await manager.getOrCreate(server('s1'));

    clients[0].emit('close');
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining(`${session.localPort}`)
      )
    );
    expect(manager.list()).toHaveLength(0);
  });

  it('stops only the targeted server on stopServer()', async () => {
    const { manager } = setup();
    const s1 = await manager.getOrCreate(server('s1'));
    const s2 = await manager.getOrCreate(server('s2'));

    await manager.stopServer('s1');

    expect(manager.list().map((entry) => entry.id)).toEqual([s2.id]);
    expect(manager.get(s1.id)).toBeUndefined();
    await manager.dispose();
  });

  it('cancels and cleans up an in-flight connection when stopServer() or dispose() runs mid-connect', async () => {
    let resolveFirst!: (conn: { client: never; handle: { config: {}; dispose: ReturnType<typeof vi.fn> } }) => void;
    const firstClient = new FakeClient();
    const firstDispose = vi.fn();
    const secondClient = new FakeClient();
    const secondDispose = vi.fn();
    let calls = 0;

    const createConnection = vi.fn(
      () =>
        new Promise<{ client: never; handle: { config: {}; dispose: ReturnType<typeof vi.fn> } }>((resolve) => {
          calls += 1;
          if (calls === 1) {
            resolveFirst = resolve;
          } else {
            resolve({
              client: secondClient as never,
              handle: { config: {}, dispose: secondDispose }
            });
          }
        })
    );
    const startProxy = vi.fn(async () => 41001);
    const stopProxy = vi.fn(async () => undefined);

    const manager = new ProxySessionManager({
      createConnection,
      createProxy: () => ({ start: startProxy, stop: stopProxy })
    });

    const inflight = manager.getOrCreate(server('s1'));
    await manager.stopServer('s1');

    // A new startup for the same server right after stopServer() must not wait on the cancelled attempt.
    const fresh = await manager.getOrCreate(server('s1'));
    expect(fresh.localPort).toBe(41001);
    expect(manager.list('s1')).toHaveLength(1);

    resolveFirst({
      client: firstClient as never,
      handle: { config: {}, dispose: firstDispose }
    });
    await expect(inflight).rejects.toThrow(/cancelled/i);
    expect(firstClient.end).toHaveBeenCalledTimes(1);
    expect(firstDispose).toHaveBeenCalledTimes(1);
    expect(manager.list('s1')).toHaveLength(1);

    await manager.dispose();
    await expect(manager.getOrCreate(server('s1'))).rejects.toThrow(/disposed/i);
  });

  it('starts with 1 connection, scales out on concurrency, scales back in when idle, and reaps idle sessions', async () => {
    const clients: FakeClient[] = [];
    const disposes: Array<ReturnType<typeof vi.fn>> = [];
    const backgrounds: Array<boolean | undefined> = [];
    const openChannels: EventEmitter[] = [];
    const notify = vi.fn();
    let forwardClient:
      | {
          forwardOut: (
            si: string,
            sp: number,
            di: string,
            dp: number,
            cb: (err: undefined, ch: EventEmitter) => void
          ) => void;
        }
      | undefined;

    const manager = new ProxySessionManager({
      poolSize: 3,
      scaleUpThreshold: 2,
      extraIdleTimeoutMs: 120,
      idleSessionTimeoutMs: 260,
      idleCheckIntervalMs: 20,
      notify,
      createConnection: async (_srv, ctx) => {
        backgrounds.push(ctx?.background);
        const client = new FakeClient();
        client.forwardOut.mockImplementation(
          (_si: string, _sp: number, _di: string, _dp: number, cb: (err: undefined, ch: EventEmitter) => void) => {
            const ch = new EventEmitter();
            openChannels.push(ch);
            cb(undefined, ch);
          }
        );
        const dispose = vi.fn();
        clients.push(client);
        disposes.push(dispose);
        return { client: client as never, handle: { config: {}, dispose } };
      },
      createProxy: (client) => {
        forwardClient = client as never;
        return { start: async () => 42000, stop: async () => undefined };
      }
    });

    const session = await manager.getOrCreate(server('s1'));
    expect(session.localPort).toBe(42000);
    // Initially opens only 1 low-profile connection.
    expect(clients).toHaveLength(1);
    expect(manager.poolSizeFor(session.id)).toBe(1);

    // Trigger >= 4 concurrent streams to scale out to poolSize=3 (1 + floor(4/2) = 3).
    const cb = vi.fn();
    forwardClient!.forwardOut('127.0.0.1', 1, 'a.internal', 80, cb);
    forwardClient!.forwardOut('127.0.0.1', 2, 'b.internal', 80, cb);
    forwardClient!.forwardOut('127.0.0.1', 3, 'c.internal', 80, cb);
    forwardClient!.forwardOut('127.0.0.1', 4, 'd.internal', 80, cb);

    await vi.waitFor(() => expect(manager.poolSizeFor(session.id)).toBe(3), { interval: 5 });
    expect(backgrounds).toEqual([undefined, true, true]);

    // Subsequent streams balance onto the newly warmed connections.
    forwardClient!.forwardOut('127.0.0.1', 5, 'e.internal', 80, cb);
    forwardClient!.forwardOut('127.0.0.1', 6, 'f.internal', 80, cb);
    expect(clients[1].forwardOut).toHaveBeenCalledTimes(1);
    expect(clients[2].forwardOut).toHaveBeenCalledTimes(1);

    // Close all active channels -> extra idle connections scale back down to 1.
    for (const ch of openChannels) {
      ch.emit('close');
    }
    await vi.waitFor(() => expect(manager.poolSizeFor(session.id)).toBe(1));
    expect(clients[1].end).toHaveBeenCalledTimes(1);
    expect(clients[2].end).toHaveBeenCalledTimes(1);
    expect(clients[0].end).not.toHaveBeenCalled();

    // After full idle timeout, the entire session is reaped automatically.
    await vi.waitFor(() => expect(manager.list()).toHaveLength(0), { timeout: 1000 });
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('idle'));
  });

  it('skips elastic scale-out when keyboard-interactive (2FA) was used', async () => {
    const clients: FakeClient[] = [];
    let forwardClient:
      | {
          forwardOut: (
            si: string,
            sp: number,
            di: string,
            dp: number,
            cb: (err: undefined, ch: EventEmitter) => void
          ) => void;
        }
      | undefined;

    const createConnection = vi.fn(async () => {
      const client = new FakeClient();
      client.forwardOut.mockImplementation(
        (_si: string, _sp: number, _di: string, _dp: number, cb: (err: undefined, ch: EventEmitter) => void) =>
          cb(undefined, new EventEmitter())
      );
      clients.push(client);
      return {
        client: client as never,
        handle: { config: {}, dispose: vi.fn() },
        usedKeyboardInteractive: true
      };
    });

    const manager = new ProxySessionManager({
      poolSize: 4,
      scaleUpThreshold: 1,
      createConnection,
      createProxy: (client) => {
        forwardClient = client as never;
        return { start: async () => 42001, stop: async () => undefined };
      }
    });

    await manager.getOrCreate(server('s-2fa'));
    forwardClient!.forwardOut('127.0.0.1', 1, 'a.internal', 80, vi.fn());
    forwardClient!.forwardOut('127.0.0.1', 2, 'b.internal', 80, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createConnection).toHaveBeenCalledTimes(1);
    await manager.dispose();
  });
});
