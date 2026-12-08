import * as vscode from 'vscode';
import { isLocalDesktopEnvironment, normalizeProxyTargetUrl } from '../browser/BrowserLauncher';
import type { ProxyRoutingMode } from '../browser/gfwPacRules';
import { pickServer } from '../extension/serverHelpers';
import { t } from '../i18n/t';
import type { ActiveProxySession } from '../ssh/ProxySessionManager';
import type { ServerTreeItem } from '../tree/TreeItems';
import { formatError } from '../utils/errors';
import { showTimedNotification } from '../utils/notifications';
import type { CommandContext } from './commandContext';

export function refreshProxyStatusBar(
  statusBar: vscode.StatusBarItem,
  active: ActiveProxySession[]
): void {
  if (active.length === 0) {
    statusBar.hide();
    return;
  }
  statusBar.text = t('$(globe) AT Proxy: {count}', { count: active.length });
  statusBar.tooltip = active
    .map((session) => `socks5://127.0.0.1:${session.localPort} (${session.serverLabel})`)
    .join('\n');
  statusBar.command = 'sshManager.manageWebProxies';
  statusBar.show();
}

export function registerProxyBrowserCommands(ctx: CommandContext): vscode.Disposable[] {
  const { configManager, proxySessionManager, browserLauncher } = ctx;

  return [
    vscode.commands.registerCommand(
      'sshManager.openBrowserViaProxy',
      async (item?: ServerTreeItem, rawUrl?: string) => {
        if (
          !isLocalDesktopEnvironment({
            remoteName: vscode.env.remoteName,
            isWebUi: vscode.env.uiKind === vscode.UIKind.Web
          })
        ) {
          void vscode.window.showErrorMessage(
            t('Opening a proxied browser window is only supported in a local desktop VS Code window.')
          );
          return;
        }

        const server = item?.server ?? (await pickServer(configManager));
        if (!server) {
          return;
        }

        const config = vscode.workspace.getConfiguration('sshManager');
        const configuredPath = config.get<string>('proxyBrowserPath', '').trim();
        const routingMode: ProxyRoutingMode = config.get<string>('proxyRoutingMode', 'pac') === 'global' ? 'global' : 'pac';

        try {
          const url = rawUrl?.trim() ? normalizeProxyTargetUrl(rawUrl) : undefined;
          // Resolve the local browser binary before opening an SSH connection so missing
          // browser installs fail immediately without triggering SSH auth / 2FA prompts.
          const executablePath = await browserLauncher.resolveExecutable(configuredPath || undefined);

          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: t('Starting SSH web proxy via {label}...', { label: server.label }),
              cancellable: false
            },
            async () => {
              const hadExistingSession = proxySessionManager.list(server.id).length > 0;
              const session = await proxySessionManager.getOrCreate(server);
              try {
                await browserLauncher.launch({
                  url,
                  proxyPort: session.localPort,
                  serverId: server.id,
                  routingMode,
                  configuredPath: configuredPath || undefined,
                  executablePath
                });
              } catch (error) {
                if (!hadExistingSession) {
                  await proxySessionManager.stop(session.id).catch(() => undefined);
                }
                throw error;
              }
              showTimedNotification(
                t('Opened proxied browser via {label} (socks5://127.0.0.1:{localPort}).', {
                  label: server.label,
                  localPort: session.localPort
                })
              );
            }
          );
        } catch (error) {
          void vscode.window.showErrorMessage(formatError(error));
        }
      }
    ),

    vscode.commands.registerCommand('sshManager.manageWebProxies', async () => {
      const active = proxySessionManager.list();
      if (active.length === 0) {
        void vscode.window.showInformationMessage(t('No active SSH web proxies.'));
        return;
      }

      const picked = await vscode.window.showQuickPick(
        active.map((session) => ({
          label: `socks5://127.0.0.1:${session.localPort}`,
          description: session.serverLabel,
          detail: t('Started {time}', { time: new Date(session.startedAt).toLocaleString() }),
          session
        })),
        { placeHolder: t('Manage active SSH web proxies') }
      );
      if (!picked) {
        return;
      }

      const openWindowAction = t('Open Browser Window');
      const copyAction = t('Copy Proxy Address');
      const stopAction = t('Stop Proxy');
      const action = await vscode.window.showQuickPick([openWindowAction, copyAction, stopAction], {
        placeHolder: `socks5://127.0.0.1:${picked.session.localPort} (${picked.session.serverLabel})`
      });
      if (action === openWindowAction) {
        const config = vscode.workspace.getConfiguration('sshManager');
        const configuredPath = config.get<string>('proxyBrowserPath', '').trim();
        const routingMode: ProxyRoutingMode = config.get<string>('proxyRoutingMode', 'pac') === 'global' ? 'global' : 'pac';
        try {
          const executablePath = await browserLauncher.resolveExecutable(configuredPath || undefined);
          await browserLauncher.launch({
            proxyPort: picked.session.localPort,
            serverId: picked.session.serverId,
            routingMode,
            configuredPath: configuredPath || undefined,
            executablePath
          });
        } catch (error) {
          void vscode.window.showErrorMessage(formatError(error));
        }
        return;
      }
      if (action === copyAction) {
        await vscode.env.clipboard.writeText(`socks5://127.0.0.1:${picked.session.localPort}`);
        return;
      }
      if (action === stopAction) {
        await proxySessionManager.stop(picked.session.id);
        void vscode.window.showInformationMessage(
          t('Stopped SSH web proxy 127.0.0.1:{localPort}.', { localPort: picked.session.localPort })
        );
      }
    })
  ];
}
