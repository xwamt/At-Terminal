import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProxyRoutingMode } from './gfwPacRules';

export interface BrowserLauncherDeps {
  profileRoot?: string;
  resolveExecutable?: (configuredPath?: string) => Promise<string>;
  spawnProcess?: (executable: string, args: string[], options: { stdio: 'ignore'; detached: boolean }) => ChildProcess;
  makeTempDir?: () => Promise<string>;
  ensureDir?: (dir: string) => Promise<void>;
  removeDir?: (dir: string) => Promise<void>;
}

export interface LaunchedProxyBrowser {
  executablePath: string;
  profileDir: string;
  pid?: number;
  dispose(): Promise<void>;
}

/**
 * Rejects non-HTTP(S) schemes and supplies a sensible default scheme when the user
 * enters a bare host or `host:port` (using `http://` when an explicit port like `:8080`
 * is present without TLS hint, `https://` otherwise).
 */
export function normalizeProxyTargetUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Target URL is required.');
  }
  let candidate = trimmed;
  // `host:port` is not a URL scheme. Only treat a `scheme:` prefix as explicit when
  // it is not immediately followed by a port number (`grafana.internal:3000`).
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d)/.test(candidate)) {
    const hasExplicitNonTlsPort = /:\d+(?:\/|$)/.test(candidate) && !/:443(?:\/|$)/.test(candidate);
    candidate = `${hasExplicitNonTlsPort ? 'http' : 'https'}://${candidate}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid URL: "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}". Only http:// and https:// are supported.`);
  }
  return parsed.toString();
}

export function buildBrowserProxyArgs(options: {
  url?: string;
  proxyPort: number;
  profileDir: string;
  routingMode?: ProxyRoutingMode;
}): string[] {
  const routingMode = options.routingMode ?? 'pac';
  const proxyArgs =
    routingMode === 'global'
      ? [
          `--proxy-server=socks5://127.0.0.1:${options.proxyPort}`,
          '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'
        ]
      : [`--proxy-pac-url=http://127.0.0.1:${options.proxyPort}/proxy.pac`];

  return [
    '--new-window',
    ...proxyArgs,
    '--disable-quic',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--metrics-recording-only',
    '--no-pings',
    '--no-service-autorun',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--disable-features=OptimizationHints,MediaRouter,DialMediaRouteProvider,DnsOverHttps,Translate',
    `--user-data-dir=${options.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(options.url ? [options.url] : [])
  ];
}

export function isLocalDesktopEnvironment(env: { remoteName?: string; isWebUi?: boolean }): boolean {
  return !env.remoteName && !env.isWebUi;
}

export async function resolveBrowserExecutable(options: {
  configuredPath?: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => Promise<boolean>;
  lookupCommand?: (cmd: string) => Promise<string | undefined>;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<string> {
  const exists = options.exists ?? defaultExecutableExists;
  const configured = options.configuredPath?.trim();
  if (configured) {
    if (await exists(configured)) {
      return configured;
    }
    throw new Error(`Configured proxy browser executable was not found: ${configured}`);
  }

  const platform = options.platform ?? process.platform;
  const candidates = candidateBrowserPaths(platform, options.env ?? process.env);
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return candidate;
    }
  }

  if (platform === 'linux') {
    const lookup = options.lookupCommand ?? lookupOnPath;
    for (const command of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) {
      const resolved = await lookup(command);
      if (resolved) {
        return resolved;
      }
    }
  }

  throw new Error(
    'No Chromium-based browser (Chrome, Edge, Brave, or Chromium) was found. Configure "sshManager.proxyBrowserPath" in settings.'
  );
}

function candidateBrowserPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ];
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(
      (value): value is string => Boolean(value)
    );
    const relative = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'Chromium\\Application\\chrome.exe'
    ];
    return roots.flatMap((root) => relative.map((sub) => join(root, sub)));
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser'
  ];
}

function safeProfileDirectoryName(serverId: string): string {
  const sanitized = serverId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const digest = createHash('sha256').update(serverId).digest('hex').slice(0, 12);
  return sanitized ? `${sanitized}-${digest}` : digest;
}

async function defaultExecutableExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function lookupOnPath(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('which', [command], (error, stdout) => {
      if (error) {
        resolve(undefined);
        return;
      }
      const line = stdout.trim().split('\n')[0];
      resolve(line || undefined);
    });
  });
}

/**
 * Launches isolated Chromium browser windows bound to a local SOCKS5 proxy port.
 * Uses a persistent per-server `--user-data-dir` (when `profileRoot` is configured
 * and not held by a different proxy port) so HTTP cache and TLS tickets survive across
 * launches, falling back to a temporary directory whenever port isolation requires it.
 */
export class BrowserLauncher {
  private readonly active = new Set<LaunchedProxyBrowser>();
  private readonly activeProfilePorts = new Map<string, { proxyPort: number; count: number }>();

  constructor(private readonly deps: BrowserLauncherDeps = {}) {}

  async resolveExecutable(configuredPath?: string): Promise<string> {
    const resolveExe = this.deps.resolveExecutable ?? ((path) => resolveBrowserExecutable({ configuredPath: path }));
    return resolveExe(configuredPath);
  }

  async launch(options: {
    url?: string;
    proxyPort: number;
    serverId?: string;
    routingMode?: ProxyRoutingMode;
    configuredPath?: string;
    executablePath?: string;
    onExit?: () => void;
  }): Promise<LaunchedProxyBrowser> {
    const executablePath = options.executablePath ?? (await this.resolveExecutable(options.configuredPath));
    const makeTempDir = this.deps.makeTempDir ?? (() => mkdtemp(join(tmpdir(), 'at-terminal-proxy-browser-')));
    const ensureDir = this.deps.ensureDir ?? (async (dir) => {
      await mkdir(dir, { recursive: true });
    });
    const removeDir = this.deps.removeDir ?? ((dir) => rm(dir, { recursive: true, force: true }));
    const spawnProcess =
      this.deps.spawnProcess ??
      ((exe, args, spawnOptions) => spawn(exe, args, { ...spawnOptions, windowsHide: false }));

    const allocated = await this.allocateProfileDir(options.serverId, options.proxyPort, ensureDir, makeTempDir);
    const { profileDir, isTemp } = allocated;
    const args = buildBrowserProxyArgs({
      url: options.url,
      proxyPort: options.proxyPort,
      profileDir,
      routingMode: options.routingMode
    });

    let child: ChildProcess;
    try {
      child = spawnProcess(executablePath, args, { stdio: 'ignore', detached: false });
    } catch (error) {
      this.releaseProfileAllocation(profileDir, isTemp);
      if (isTemp) {
        await removeDir(profileDir).catch(() => undefined);
      }
      throw error;
    }

    let cleaned = false;
    const cleanupProfile = async (): Promise<void> => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      this.active.delete(handle);
      this.releaseProfileAllocation(profileDir, isTemp);
      if (isTemp) {
        await removeDir(profileDir).catch(() => undefined);
      }
    };

    const handle: LaunchedProxyBrowser = {
      executablePath,
      profileDir,
      pid: child.pid,
      dispose: async () => {
        if (!child.killed) {
          child.kill();
        }
        await cleanupProfile();
      }
    };

    this.active.add(handle);
    child.once('exit', () => {
      // The user-visible "window closed" signal must not wait on filesystem cleanup.
      options.onExit?.();
      void cleanupProfile();
    });
    child.once('error', () => {
      void cleanupProfile();
    });

    return handle;
  }

  async clearServerProfile(serverId: string): Promise<void> {
    if (!this.deps.profileRoot) {
      return;
    }
    const persistentDir = join(this.deps.profileRoot, safeProfileDirectoryName(serverId));
    if (this.activeProfilePorts.has(persistentDir)) {
      return;
    }
    const removeDir = this.deps.removeDir ?? ((dir) => rm(dir, { recursive: true, force: true }));
    await removeDir(persistentDir).catch(() => undefined);
  }

  async disposeAll(): Promise<void> {
    for (const handle of [...this.active]) {
      await handle.dispose();
    }
  }

  private async allocateProfileDir(
    serverId: string | undefined,
    proxyPort: number,
    ensureDir: (dir: string) => Promise<void>,
    makeTempDir: () => Promise<string>
  ): Promise<{ profileDir: string; isTemp: boolean }> {
    if (this.deps.profileRoot && serverId) {
      const persistentDir = join(this.deps.profileRoot, safeProfileDirectoryName(serverId));
      const active = this.activeProfilePorts.get(persistentDir);
      if (!active || active.proxyPort === proxyPort) {
        await ensureDir(persistentDir);
        this.activeProfilePorts.set(persistentDir, {
          proxyPort,
          count: (active?.count ?? 0) + 1
        });
        return { profileDir: persistentDir, isTemp: false };
      }
    }
    return { profileDir: await makeTempDir(), isTemp: true };
  }

  private releaseProfileAllocation(profileDir: string, isTemp: boolean): void {
    if (isTemp) {
      return;
    }
    const entry = this.activeProfilePorts.get(profileDir);
    if (!entry) {
      return;
    }
    if (entry.count <= 1) {
      this.activeProfilePorts.delete(profileDir);
    } else {
      entry.count -= 1;
    }
  }
}
