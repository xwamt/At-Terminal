import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  BrowserLauncher,
  buildBrowserProxyArgs,
  isLocalDesktopEnvironment,
  normalizeProxyTargetUrl,
  resolveBrowserExecutable
} from '../../src/browser/BrowserLauncher';

describe('BrowserLauncher helpers', () => {
  it('normalizes bare hostnames to https:// and rejects non-HTTP(S) schemes', () => {
    expect(normalizeProxyTargetUrl('https://internal.example.com:8443/app')).toBe(
      'https://internal.example.com:8443/app'
    );
    expect(normalizeProxyTargetUrl('10.0.1.5:8080/dashboard')).toBe('http://10.0.1.5:8080/dashboard');
    expect(normalizeProxyTargetUrl('grafana.internal')).toBe('https://grafana.internal/');
    expect(() => normalizeProxyTargetUrl('file:///etc/passwd')).toThrow(/http/i);
    expect(() => normalizeProxyTargetUrl('javascript:alert(1)')).toThrow(/http/i);
  });

  it('builds isolated Chromium --new-window flags with PAC routing by default and global SOCKS5 option', () => {
    const pacMode = buildBrowserProxyArgs({
      proxyPort: 45123,
      profileDir: '/tmp/at-profile-1'
    });
    expect(pacMode).toContain('--new-window');
    expect(pacMode).toContain('--proxy-pac-url=http://127.0.0.1:45123/proxy.pac');
    expect(pacMode.some((arg) => arg.startsWith('--host-resolver-rules='))).toBe(false);
    expect(pacMode).toContain('--disable-quic');
    expect(pacMode).toContain('--disable-background-networking');
    expect(pacMode).toContain('--disable-component-update');
    expect(pacMode).toContain('--user-data-dir=/tmp/at-profile-1');
    expect(pacMode).toContain('--no-first-run');
    expect(pacMode).toContain('--no-default-browser-check');
    expect(pacMode.some((arg) => arg.startsWith('--app='))).toBe(false);

    const globalMode = buildBrowserProxyArgs({
      url: 'https://grafana.internal/',
      proxyPort: 45123,
      profileDir: '/tmp/at-profile-1',
      routingMode: 'global'
    });
    expect(globalMode).toContain('--proxy-server=socks5://127.0.0.1:45123');
    expect(globalMode).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(globalMode[globalMode.length - 1]).toBe('https://grafana.internal/');
    expect(globalMode.some((arg) => arg.startsWith('--app='))).toBe(false);
  });

  it('prefers valid configuredPath over default candidates and fails clearly if configuredPath is missing', async () => {
    await expect(
      resolveBrowserExecutable({
        configuredPath: '/custom/chrome',
        exists: async (p) => p === '/custom/chrome'
      })
    ).resolves.toBe('/custom/chrome');

    await expect(
      resolveBrowserExecutable({
        configuredPath: '/missing/chrome',
        exists: async () => false
      })
    ).rejects.toThrow('/missing/chrome');
  });

  it('finds platform candidates on darwin/win32 and uses PATH lookup on linux', async () => {
    await expect(
      resolveBrowserExecutable({
        platform: 'darwin',
        exists: async (p) => p.includes('Microsoft Edge.app')
      })
    ).resolves.toBe('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');

    await expect(
      resolveBrowserExecutable({
        platform: 'linux',
        exists: async () => false,
        lookupCommand: async (cmd) => (cmd === 'chromium' ? '/usr/bin/chromium' : undefined)
      })
    ).resolves.toBe('/usr/bin/chromium');
  });

  it('detects remote or web VS Code environments', () => {
    expect(isLocalDesktopEnvironment({ remoteName: undefined, isWebUi: false })).toBe(true);
    expect(isLocalDesktopEnvironment({ remoteName: 'ssh-remote', isWebUi: false })).toBe(false);
    expect(isLocalDesktopEnvironment({ remoteName: undefined, isWebUi: true })).toBe(false);
  });

  it('spawns browser and cleans up temporary profile directory when the child exits', async () => {
    class FakeChild extends EventEmitter {
      pid = 9999;
      killed = false;
      kill = vi.fn(() => {
        this.killed = true;
        return true;
      });
    }
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child as never);
    const mkdtempFn = vi.fn(async () => '/tmp/at-terminal-browser-xyz');
    const rmFn = vi.fn(async () => undefined);
    const onExit = vi.fn();

    const launcher = new BrowserLauncher({
      resolveExecutable: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      spawnProcess: spawnFn,
      makeTempDir: mkdtempFn,
      removeDir: rmFn
    });

    const launched = await launcher.launch({
      url: 'https://grafana.internal/',
      proxyPort: 45123,
      onExit
    });

    expect(launched.pid).toBe(9999);
    expect(spawnFn).toHaveBeenCalledWith(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      expect.arrayContaining([
        '--new-window',
        'https://grafana.internal/',
        '--proxy-pac-url=http://127.0.0.1:45123/proxy.pac',
        '--user-data-dir=/tmp/at-terminal-browser-xyz'
      ]),
      expect.objectContaining({ stdio: 'ignore' })
    );

    child.emit('exit', 0, null);
    await vi.waitFor(() => expect(rmFn).toHaveBeenCalledWith('/tmp/at-terminal-browser-xyz'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('reuses a persistent per-server profile when proxyPort matches and isolates to temp dir on port conflict', async () => {
    class FakeChild extends EventEmitter {
      pid = 1001;
      killed = false;
      kill = vi.fn(() => {
        this.killed = true;
        return true;
      });
    }
    const children: FakeChild[] = [];
    const ensureDir = vi.fn(async () => undefined);
    const makeTempDir = vi.fn(async () => '/tmp/at-fallback-temp');
    const removeDir = vi.fn(async () => undefined);

    const launcher = new BrowserLauncher({
      profileRoot: '/storage/proxy-profiles',
      resolveExecutable: async () => '/usr/bin/chrome',
      spawnProcess: () => {
        const c = new FakeChild();
        children.push(c);
        return c as never;
      },
      ensureDir,
      makeTempDir,
      removeDir
    });

    const first = await launcher.launch({ serverId: 'srv-1', proxyPort: 45001 });
    expect(first.profileDir).toMatch(/^\/storage\/proxy-profiles\/srv-1-/);
    expect(ensureDir).toHaveBeenCalledTimes(1);

    // Same server + same port shares the persistent profile dir.
    const second = await launcher.launch({ serverId: 'srv-1', proxyPort: 45001 });
    expect(second.profileDir).toBe(first.profileDir);

    // Different proxyPort while persistent dir is still held by an active window falls back to temp dir.
    const conflict = await launcher.launch({ serverId: 'srv-1', proxyPort: 45002 });
    expect(conflict.profileDir).toBe('/tmp/at-fallback-temp');
    expect(makeTempDir).toHaveBeenCalledTimes(1);

    // Closing the persistent windows does NOT delete the persistent profile directory.
    children[0].emit('exit', 0, null);
    children[1].emit('exit', 0, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(removeDir).not.toHaveBeenCalledWith(first.profileDir);

    // Closing the fallback window removes its temp directory.
    children[2].emit('exit', 0, null);
    await vi.waitFor(() => expect(removeDir).toHaveBeenCalledWith('/tmp/at-fallback-temp'));

    // clearServerProfile removes the persistent dir once no active window uses it.
    await launcher.clearServerProfile('srv-1');
    expect(removeDir).toHaveBeenCalledWith(first.profileDir);
  });
});
