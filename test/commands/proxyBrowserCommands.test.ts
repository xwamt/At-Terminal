import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { refreshProxyStatusBar, registerProxyBrowserCommands } from '../../src/commands/proxyBrowserCommands';
import type { CommandContext } from '../../src/commands/commandContext';
import type { ServerConfig } from '../../src/config/schema';

function makeServer(): ServerConfig {
  return {
    id: 'srv-1',
    label: 'Bastion',
    host: 'bastion.example.com',
    port: 22,
    username: 'ops',
    authType: 'password',
    keepAliveInterval: 30,
    encoding: 'utf-8',
    createdAt: 1,
    updatedAt: 1
  };
}

describe('proxyBrowserCommands', () => {
  beforeEach(() => {
    (vscode.window as unknown as { __resetDialogs(): void }).__resetDialogs();
    (vscode.env as { remoteName?: string; uiKind: vscode.UIKind }).remoteName = undefined;
    (vscode.env as { remoteName?: string; uiKind: vscode.UIKind }).uiKind = vscode.UIKind.Desktop;
  });

  it('updates the proxy status bar visibility and tooltip', () => {
    const statusBar = vscode.window.createStatusBarItem() as vscode.StatusBarItem & {
      visible: boolean;
    };
    refreshProxyStatusBar(statusBar, []);
    expect(statusBar.visible).toBe(false);

    refreshProxyStatusBar(statusBar, [
      { id: 'p1', serverId: 'srv-1', serverLabel: 'Bastion', localPort: 45123, startedAt: 1000 }
    ]);
    expect(statusBar.visible).toBe(true);
    expect(statusBar.text).toContain('1');
    expect(statusBar.tooltip).toContain('socks5://127.0.0.1:45123');
    expect(statusBar.command).toBe('sshManager.manageWebProxies');
  });

  it('starts a proxy session and launches a full proxied browser window without requiring a URL', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registerSpy = vi
      .spyOn(vscode.commands, 'registerCommand')
      .mockImplementation((command: string, cb: (...args: unknown[]) => unknown) => {
        handlers.set(command, cb);
        return { dispose: () => undefined };
      });

    const getOrCreate = vi.fn(async (srv: ServerConfig) => ({
      id: 'proxy-1',
      serverId: srv.id,
      serverLabel: srv.label,
      localPort: 45123,
      startedAt: 1000
    }));
    const resolveExecutable = vi.fn(async () => '/usr/bin/chrome');
    const launch = vi.fn(async () => ({
      executablePath: '/usr/bin/chrome',
      profileDir: '/tmp/profile',
      pid: 123,
      dispose: async () => undefined
    }));

    const ctx = {
      configManager: { listServers: async () => [makeServer()] },
      proxySessionManager: { getOrCreate, list: () => [], stop: vi.fn() },
      browserLauncher: { resolveExecutable, launch }
    } as unknown as CommandContext;

    registerProxyBrowserCommands(ctx);

    const openCmd = handlers.get('sshManager.openBrowserViaProxy');
    expect(openCmd).toBeDefined();
    await openCmd!({ server: makeServer() });

    expect(resolveExecutable).toHaveBeenCalledTimes(1);
    expect(getOrCreate).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        url: undefined,
        proxyPort: 45123,
        executablePath: '/usr/bin/chrome'
      })
    );

    await openCmd!({ server: makeServer() }, 'grafana.internal:3000');
    expect(launch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: 'http://grafana.internal:3000/',
        proxyPort: 45123,
        executablePath: '/usr/bin/chrome'
      })
    );
    registerSpy.mockRestore();
  });

  it('fails before opening an SSH connection when no local browser executable is found', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registerSpy = vi
      .spyOn(vscode.commands, 'registerCommand')
      .mockImplementation((command: string, cb: (...args: unknown[]) => unknown) => {
        handlers.set(command, cb);
        return { dispose: () => undefined };
      });
    const errorSpy = vi.spyOn(vscode.window, 'showErrorMessage');

    const getOrCreate = vi.fn();
    const resolveExecutable = vi.fn(async () => {
      throw new Error('No Chromium-based browser was found.');
    });

    const ctx = {
      configManager: { listServers: async () => [makeServer()] },
      proxySessionManager: { getOrCreate, list: () => [], stop: vi.fn() },
      browserLauncher: { resolveExecutable, launch: vi.fn() }
    } as unknown as CommandContext;

    registerProxyBrowserCommands(ctx);

    await handlers.get('sshManager.openBrowserViaProxy')!({ server: makeServer() });

    expect(getOrCreate).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('No Chromium-based browser was found.');
    registerSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('rolls back a newly created proxy session if browser launch fails', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registerSpy = vi
      .spyOn(vscode.commands, 'registerCommand')
      .mockImplementation((command: string, cb: (...args: unknown[]) => unknown) => {
        handlers.set(command, cb);
        return { dispose: () => undefined };
      });
    const errorSpy = vi.spyOn(vscode.window, 'showErrorMessage');

    const stop = vi.fn(async () => true);
    const getOrCreate = vi.fn(async (srv: ServerConfig) => ({
      id: 'proxy-new',
      serverId: srv.id,
      serverLabel: srv.label,
      localPort: 45124,
      startedAt: 1000
    }));

    const ctx = {
      configManager: { listServers: async () => [makeServer()] },
      proxySessionManager: { getOrCreate, list: () => [], stop },
      browserLauncher: {
        resolveExecutable: vi.fn(async () => '/usr/bin/chrome'),
        launch: vi.fn(async () => {
          throw new Error('spawn failed');
        })
      }
    } as unknown as CommandContext;

    registerProxyBrowserCommands(ctx);

    await handlers.get('sshManager.openBrowserViaProxy')!({ server: makeServer() });

    expect(stop).toHaveBeenCalledWith('proxy-new');
    expect(errorSpy).toHaveBeenCalledWith('spawn failed');
    registerSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('manages active web proxies: empty state, open window, copy address, and stop proxy', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registerSpy = vi
      .spyOn(vscode.commands, 'registerCommand')
      .mockImplementation((command: string, cb: (...args: unknown[]) => unknown) => {
        handlers.set(command, cb);
        return { dispose: () => undefined };
      });
    const infoSpy = vi.spyOn(vscode.window, 'showInformationMessage');
    const clipboardSpy = vi.spyOn(vscode.env.clipboard, 'writeText');

    const activeSession = {
      id: 'proxy-1',
      serverId: 'srv-1',
      serverLabel: 'Bastion',
      localPort: 45123,
      startedAt: 1000
    };
    const list = vi.fn(() => [] as typeof activeSession[]);
    const stop = vi.fn(async () => true);
    const launch = vi.fn(async () => ({
      executablePath: '/usr/bin/chrome',
      profileDir: '/tmp/profile',
      pid: 123,
      dispose: async () => undefined
    }));

    const ctx = {
      configManager: { listServers: async () => [makeServer()] },
      proxySessionManager: { getOrCreate: vi.fn(), list, stop },
      browserLauncher: { resolveExecutable: vi.fn(async () => '/usr/bin/chrome'), launch }
    } as unknown as CommandContext;

    registerProxyBrowserCommands(ctx);
    const manageCmd = handlers.get('sshManager.manageWebProxies')!;

    // 1. No active proxies
    await manageCmd();
    expect(infoSpy).toHaveBeenCalledWith('No active SSH web proxies.');

    // 2. Open another browser window
    list.mockReturnValue([activeSession]);
    (vscode.window as unknown as { __setQuickPickResults(values: unknown[]): void }).__setQuickPickResults([
      { label: 'socks5://127.0.0.1:45123', session: activeSession },
      'Open Browser Window'
    ]);
    await manageCmd();
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyPort: 45123,
        executablePath: '/usr/bin/chrome'
      })
    );

    // 3. Copy proxy address
    (vscode.window as unknown as { __setQuickPickResults(values: unknown[]): void }).__setQuickPickResults([
      { label: 'socks5://127.0.0.1:45123', session: activeSession },
      'Copy Proxy Address'
    ]);
    await manageCmd();
    expect(clipboardSpy).toHaveBeenCalledWith('socks5://127.0.0.1:45123');
    expect(stop).not.toHaveBeenCalled();

    // 4. Stop proxy
    (vscode.window as unknown as { __setQuickPickResults(values: unknown[]): void }).__setQuickPickResults([
      { label: 'socks5://127.0.0.1:45123', session: activeSession },
      'Stop Proxy'
    ]);
    await manageCmd();
    expect(stop).toHaveBeenCalledWith('proxy-1');
    expect(infoSpy).toHaveBeenCalledWith('Stopped SSH web proxy 127.0.0.1:45123.');

    registerSpy.mockRestore();
    infoSpy.mockRestore();
    clipboardSpy.mockRestore();
  });

  it('blocks launching in Remote-SSH or Web UI environments', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registerSpy = vi
      .spyOn(vscode.commands, 'registerCommand')
      .mockImplementation((command: string, cb: (...args: unknown[]) => unknown) => {
        handlers.set(command, cb);
        return { dispose: () => undefined };
      });
    const errorSpy = vi.spyOn(vscode.window, 'showErrorMessage');
    (vscode.env as { remoteName?: string }).remoteName = 'ssh-remote';

    const getOrCreate = vi.fn();
    const ctx = {
      configManager: { listServers: async () => [makeServer()] },
      proxySessionManager: { getOrCreate, list: () => [], stop: vi.fn() },
      browserLauncher: { launch: vi.fn() }
    } as unknown as CommandContext;

    registerProxyBrowserCommands(ctx);
    await handlers.get('sshManager.openBrowserViaProxy')!({ server: makeServer() });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(getOrCreate).not.toHaveBeenCalled();
    registerSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
