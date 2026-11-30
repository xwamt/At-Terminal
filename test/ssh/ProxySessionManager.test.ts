import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../../src/config/schema';
import { ProxySessionManager } from '../../src/ssh/ProxySessionManager';

class FakeClient extends EventEmitter {
  end = vi.fn();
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
});
