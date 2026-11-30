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

  it('starts a proxy session and launches the isolated browser for a chosen URL', async () => {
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
    const launch = vi.fn(async () => ({
      executablePath: '/usr/bin/chrome',
      profileDir: '/tmp/profile',
      pid: 123,
      dispose: async () => undefined
    }));

    const ctx = {
      configManager: { listServers: async () => [makeServer()] },
      proxySessionManager: { getOrCreate, list: () => [], stop: vi.fn() },
      browserLauncher: { launch }
    } as unknown as CommandContext;

    registerProxyBrowserCommands(ctx);
    (
      vscode.window as unknown as { __setInputBoxResults(values: Array<string | undefined>): void }
    ).__setInputBoxResults(['grafana.internal:3000']);

    const openCmd = handlers.get('sshManager.openBrowserViaProxy');
    expect(openCmd).toBeDefined();
    await openCmd!({ server: makeServer() });

    expect(getOrCreate).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://grafana.internal:3000/',
        proxyPort: 45123
      })
    );
    registerSpy.mockRestore();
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
