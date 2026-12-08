import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AT_SERIES_TOKEN_HEADER } from '@at-series/mcp-hub';
import { BridgeServer, createBridgeRequestHandler, readLimitedBody } from '../../src/mcp/BridgeServer';
import { BRIDGE_MAX_BODY_BYTES, BRIDGE_TOKEN_HEADER } from '../../src/mcp/BridgeProtocol';
import { AT_TERMINAL_PLUGIN_ID, AT_TERMINAL_TOOL_CATALOG } from '../../src/mcp/toolCatalog';

async function call(
  handler: ReturnType<typeof createBridgeRequestHandler>,
  options: {
    path: string;
    method?: string;
    token?: string;
    tokenHeader?: string;
    body?: unknown;
  }
) {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers[options.tokenHeader ?? AT_SERIES_TOKEN_HEADER] = options.token;
  }
  return handler({
    method: options.method ?? 'GET',
    path: options.path,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
}

function createHandler(
  overrides: {
    token?: string;
    service?: Record<string, unknown>;
    hostApp?: string;
    bridgeId?: string;
    pluginVersion?: string;
  } = {}
) {
  return createBridgeRequestHandler({
    token: overrides.token ?? 'secret',
    bridgeId: overrides.bridgeId ?? 'bridge-1',
    hostApp: (overrides.hostApp ?? 'cursor') as 'cursor',
    pluginVersion: overrides.pluginVersion ?? '0.3.0',
    service: {
      listServers: async () => ({ servers: [] }),
      getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] }),
      runRemoteCommand: vi.fn(),
      ...overrides.service
    } as never
  });
}

describe('createBridgeRequestHandler', () => {
  it('rejects requests without a valid series token', async () => {
    const handler = createHandler();

    await expect(call(handler, { path: '/health' })).resolves.toMatchObject({
      status: 401,
      body: { error: { code: 'UNAUTHORIZED' } }
    });
    await expect(
      call(handler, { path: '/health', token: 'wrong', tokenHeader: AT_SERIES_TOKEN_HEADER })
    ).resolves.toMatchObject({
      status: 401,
      body: { error: { code: 'UNAUTHORIZED' } }
    });
  });

  it('never treats a blank token as a match on either header', async () => {
    const handler = createHandler({ token: '' });

    for (const header of [AT_SERIES_TOKEN_HEADER, BRIDGE_TOKEN_HEADER]) {
      await expect(
        handler({ method: 'GET', path: '/health', headers: { [header]: '' } })
      ).resolves.toMatchObject({
        status: 401,
        body: { error: { code: 'UNAUTHORIZED' } }
      });
    }
  });

  it('compares both token headers in constant time', () => {
    const source = readFileSync('src/mcp/BridgeServer.ts', 'utf8');

    expect(source).toContain('timingSafeEqualToken');
    expect(source).not.toMatch(/===\s*token\b/);
  });

  it('accepts legacy x-at-terminal-token during migration', async () => {
    const handler = createHandler();

    await expect(
      call(handler, {
        path: '/health',
        token: 'secret',
        tokenHeader: BRIDGE_TOKEN_HEADER
      })
    ).resolves.toMatchObject({
      status: 200,
      body: { ok: true, protocolVersion: 1 }
    });
  });

  it('returns rich health shape with protocolVersion and pluginId', async () => {
    const handler = createHandler({
      service: {
        getTerminalContext: async () => ({
          connectedTerminals: [{ terminalId: 't1' }, { terminalId: 't2' }],
          knownTerminals: []
        })
      }
    });

    await expect(
      call(handler, { path: '/health', token: 'secret', tokenHeader: AT_SERIES_TOKEN_HEADER })
    ).resolves.toEqual({
      status: 200,
      body: {
        ok: true,
        protocolVersion: 1,
        bridgeId: 'bridge-1',
        pluginId: AT_TERMINAL_PLUGIN_ID,
        pluginDisplayName: 'AT Terminal',
        pluginVersion: '0.3.0',
        hostApp: 'cursor',
        pid: process.pid,
        updatedAt: expect.any(Number),
        connectedTargets: 2,
        toolCount: AT_TERMINAL_TOOL_CATALOG.length,
        targets: [
          { id: 't1', name: 't1', kind: 'ssh', state: 'connected' },
          { id: 't2', name: 't2', kind: 'ssh', state: 'connected' }
        ]
      }
    });
  });

  it('includes connected terminals and authorized configured SSH servers in /health.targets', async () => {
    const handler = createHandler({
      service: {
        getTerminalContext: async () => ({
          connectedTerminals: [
            {
              terminalId: 'term-1',
              serverId: 'srv-1',
              label: 'Prod Web',
              host: '10.0.1.5',
              port: 22,
              username: 'ops',
              connected: true,
              focused: true,
              default: true
            }
          ],
          knownTerminals: []
        }),
        listServers: async () => ({
          servers: [
            {
              id: 'srv-1',
              label: 'Prod Web',
              host: '10.0.1.5',
              port: 22,
              username: 'ops',
              authType: 'key',
              connected: true,
              agentCommandTrust: 'none',
              agentCommandAutoApprove: false
            },
            {
              id: 'srv-2',
              label: 'Staging API',
              host: '10.0.2.8',
              port: 2222,
              username: 'deploy',
              authType: 'password',
              connected: false,
              agentCommandTrust: 'none',
              agentCommandAutoApprove: false
            }
          ]
        })
      }
    });

    const response = await call(handler, {
      path: '/health',
      token: 'secret',
      tokenHeader: AT_SERIES_TOKEN_HEADER
    });
    expect(response.status).toBe(200);
    expect((response.body as { connectedTargets: number }).connectedTargets).toBe(1);
    expect((response.body as { targets: unknown }).targets).toEqual([
      {
        id: 'term-1',
        name: 'Prod Web',
        kind: 'ssh',
        state: 'connected',
        endpoint: '10.0.1.5:22',
        active: true,
        meta: { serverId: 'srv-1', username: 'ops' }
      },
      {
        id: 'srv-2',
        name: 'Staging API',
        kind: 'ssh',
        state: 'configured',
        endpoint: '10.0.2.8:2222',
        meta: { username: 'deploy' }
      }
    ]);
  });

  it('lists tools with risk fields', async () => {
    const handler = createHandler();

    const response = await call(handler, {
      path: '/tools',
      token: 'secret',
      tokenHeader: AT_SERIES_TOKEN_HEADER
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ protocolVersion: 1 });
    const tools = (response.body as { tools: Array<{ name: string; risk: string }> }).tools;
    expect(tools).toEqual(AT_TERMINAL_TOOL_CATALOG);
    expect(tools.every((tool) => typeof tool.risk === 'string')).toBe(true);
    expect(tools.find((tool) => tool.name === 'list_ssh_servers')?.risk).toBe('read');
    expect(tools.find((tool) => tool.name === 'run_remote_command')?.risk).toBe('exec');
  });

  it('invokes list_ssh_servers through POST /invoke', async () => {
    const service = {
      listServers: vi.fn(async () => ({
        servers: [
          {
            id: 'server-1',
            label: 'Production',
            host: 'server-1.example.com',
            port: 22,
            username: 'deploy',
            authType: 'password'
          }
        ]
      })),
      getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] }),
      runRemoteCommand: vi.fn()
    };
    const handler = createHandler({ service });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        tokenHeader: AT_SERIES_TOKEN_HEADER,
        body: { name: 'list_ssh_servers', arguments: {} }
      })
    ).resolves.toEqual({
      status: 200,
      body: {
        ok: true,
        name: 'list_ssh_servers',
        result: {
          servers: [
            {
              id: 'server-1',
              label: 'Production',
              host: 'server-1.example.com',
              port: 22,
              username: 'deploy',
              authType: 'password'
            }
          ]
        }
      }
    });
    expect(service.listServers).toHaveBeenCalledOnce();
  });

  it('returns terminal context through invoke', async () => {
    const handler = createHandler({
      service: {
        getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] })
      }
    });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'get_terminal_context', arguments: {} }
      })
    ).resolves.toEqual({
      status: 200,
      body: {
        ok: true,
        name: 'get_terminal_context',
        result: { connectedTerminals: [], knownTerminals: [] }
      }
    });
  });

  it('runs a command through invoke', async () => {
    const service = {
      runRemoteCommand: vi.fn(async () => ({ stdout: '/home/deploy\n', exitCode: 0 }))
    };
    const handler = createHandler({ service });

    const response = await call(handler, {
      method: 'POST',
      path: '/invoke',
      token: 'secret',
      body: {
        name: 'run_remote_command',
        arguments: { serverId: 'server-1', command: ' pwd ', timeoutMs: 1000 }
      }
    });

    expect(service.runRemoteCommand).toHaveBeenCalledWith({
      serverId: 'server-1',
      command: 'pwd',
      timeoutMs: 1000
    });
    expect(response).toMatchObject({
      status: 200,
      body: {
        ok: true,
        name: 'run_remote_command',
        result: { stdout: '/home/deploy\n', exitCode: 0 }
      }
    });
  });

  it('routes sftp tools through invoke', async () => {
    const service = {
      sftpReadFile: vi.fn(async () => ({ content: 'hello' })),
      sftpWriteFile: vi.fn(async () => ({ bytesWritten: 5 }))
    };
    const handler = createHandler({ service });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_read_file', arguments: { path: '/app.txt' } }
      })
    ).resolves.toEqual({
      status: 200,
      body: { ok: true, name: 'sftp_read_file', result: { content: 'hello' } }
    });
    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_write_file', arguments: { path: '/app.txt', content: 'hello' } }
      })
    ).resolves.toEqual({
      status: 200,
      body: { ok: true, name: 'sftp_write_file', result: { bytesWritten: 5 } }
    });
  });

  it('routes sftp_rename and sftp_delete through invoke', async () => {
    const service = {
      sftpRename: vi.fn(async () => ({ path: '/a.txt', newPath: '/b.txt' })),
      sftpDelete: vi.fn(async () => ({ path: '/a.txt', deleted: true }))
    };
    const handler = createHandler({ service });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_rename', arguments: { path: '/a.txt', newPath: '/b.txt' } }
      })
    ).resolves.toEqual({
      status: 200,
      body: { ok: true, name: 'sftp_rename', result: { path: '/a.txt', newPath: '/b.txt' } }
    });
    expect(service.sftpRename).toHaveBeenCalledWith({ path: '/a.txt', newPath: '/b.txt' });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_delete', arguments: { path: '/a.txt' } }
      })
    ).resolves.toEqual({
      status: 200,
      body: { ok: true, name: 'sftp_delete', result: { path: '/a.txt', deleted: true } }
    });
    expect(service.sftpDelete).toHaveBeenCalledWith({ path: '/a.txt' });
  });

  it('rejects sftp_rename without a newPath', async () => {
    const handler = createHandler({ service: { sftpRename: vi.fn() } });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_rename', arguments: { path: '/a.txt' } }
      })
    ).resolves.toMatchObject({
      status: 422,
      body: { error: { code: 'VALIDATION_ERROR' } }
    });
  });

  it('passes read and list offsets through to the service', async () => {
    const service = {
      sftpReadFile: vi.fn(async () => ({ content: '' })),
      sftpListDirectory: vi.fn(async () => ({ entries: [] }))
    };
    const handler = createHandler({ service });

    await call(handler, {
      method: 'POST',
      path: '/invoke',
      token: 'secret',
      body: { name: 'sftp_read_file', arguments: { path: '/var/log/app.log', offset: -4096 } }
    });
    await call(handler, {
      method: 'POST',
      path: '/invoke',
      token: 'secret',
      body: { name: 'sftp_list_directory', arguments: { path: '/etc', offset: 500, maxEntries: 500 } }
    });

    expect(service.sftpReadFile).toHaveBeenCalledWith({ path: '/var/log/app.log', offset: -4096 });
    expect(service.sftpListDirectory).toHaveBeenCalledWith({ path: '/etc', offset: 500, maxEntries: 500 });
  });

  it('rejects a negative list offset', async () => {
    const handler = createHandler({ service: { sftpListDirectory: vi.fn() } });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_list_directory', arguments: { path: '/etc', offset: -1 } }
      })
    ).resolves.toMatchObject({
      status: 422,
      body: { error: { code: 'VALIDATION_ERROR' } }
    });
  });

  it('returns USER_CANCELLED when the user declines an sftp delete', async () => {
    const handler = createHandler({
      service: {
        sftpDelete: async () => {
          throw new Error('SFTP delete was cancelled.');
        }
      }
    });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_delete', arguments: { path: '/a.txt' } }
      })
    ).resolves.toMatchObject({
      status: 499,
      body: { error: { code: 'USER_CANCELLED', message: 'SFTP delete was cancelled.' } }
    });
  });

  it('returns USER_CANCELLED when user cancels confirmation', async () => {
    const handler = createHandler({
      service: {
        runRemoteCommand: async () => {
          throw new Error('Remote command was cancelled.');
        }
      }
    });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'run_remote_command', arguments: { serverId: 'server-1', command: 'pwd' } }
      })
    ).resolves.toMatchObject({
      status: 499,
      body: { error: { code: 'USER_CANCELLED', message: 'Remote command was cancelled.' } }
    });
  });

  it('returns 422 VALIDATION_ERROR when invoke args fail schema validation', async () => {
    const handler = createHandler({
      service: {
        sftpStatPath: vi.fn()
      }
    });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'sftp_stat_path', arguments: { path: 123 } }
      })
    ).resolves.toMatchObject({
      status: 422,
      body: { error: { code: 'VALIDATION_ERROR', message: expect.stringMatching(/path|invalid|expected/i) } }
    });
  });

  it('returns 422 when run_remote_command is missing command', async () => {
    const handler = createHandler({
      service: { runRemoteCommand: vi.fn() }
    });
    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'run_remote_command', arguments: {} }
      })
    ).resolves.toMatchObject({
      status: 422,
      body: { error: { code: 'VALIDATION_ERROR' } }
    });
  });

  it('returns 404 NOT_FOUND for unknown tools', async () => {
    const handler = createHandler();
    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'does_not_exist', arguments: {} }
      })
    ).resolves.toMatchObject({
      status: 404,
      body: { error: { code: 'NOT_FOUND' } }
    });
  });
});

describe('BridgeServer.refreshCapabilities', () => {
  it('republishes the connected terminal count immediately instead of waiting for the 30s heartbeat', async () => {
    const home = await mkdtemp(join(tmpdir(), 'at-terminal-bridge-refresh-'));
    const connectedTerminals: Array<{ terminalId: string }> = [];
    const getTerminalContext = vi.fn(async () => ({ connectedTerminals, knownTerminals: [] }));
    const server = new BridgeServer({
      service: {
        listServers: async () => ({ servers: [] }),
        getTerminalContext,
        runRemoteCommand: vi.fn()
      } as never,
      home,
      hostApp: 'cursor',
      pluginVersion: '0.3.0'
    });
    try {
      await server.start();
      const bridgesDir = join(home, '.at-series', 'bridges', 'cursor');
      const readRecord = async () => {
        const files = (await readdir(bridgesDir)).filter((name) => name.endsWith('.json'));
        expect(files).toHaveLength(1);
        return JSON.parse(await readFile(join(bridgesDir, files[0]!), 'utf8')) as {
          capabilities?: { connectedTargets?: number };
        };
      };
      expect((await readRecord()).capabilities?.connectedTargets).toBe(0);

      connectedTerminals.push({ terminalId: 't1' });
      await server.refreshCapabilities();

      expect(getTerminalContext).toHaveBeenCalled();
      expect((await readRecord()).capabilities?.connectedTargets).toBe(1);
    } finally {
      await server.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('is a safe no-op before start and after dispose', async () => {
    const server = new BridgeServer({
      service: {
        listServers: async () => ({ servers: [] }),
        getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] }),
        runRemoteCommand: vi.fn()
      } as never,
      home: join(tmpdir(), 'at-terminal-bridge-never-started'),
      hostApp: 'cursor'
    });

    await expect(server.refreshCapabilities()).resolves.toBeUndefined();
    await server.dispose();
    await expect(server.refreshCapabilities()).resolves.toBeUndefined();
  });
});

describe('readLimitedBody', () => {
  it('rejects bodies larger than BRIDGE_MAX_BODY_BYTES', async () => {
    const big = 'x'.repeat(BRIDGE_MAX_BODY_BYTES + 1);
    const result = await readLimitedBody([Buffer.from(big)], BRIDGE_MAX_BODY_BYTES);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
    }
  });

  it('accepts bodies within the limit', async () => {
    const result = await readLimitedBody([Buffer.from('{"ok":true}')], BRIDGE_MAX_BODY_BYTES);
    expect(result).toEqual({ ok: true, body: '{"ok":true}' });
  });
});
