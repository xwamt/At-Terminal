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

  it('builds isolated Chromium --app flags with remote DNS and QUIC disabled', () => {
    const args = buildBrowserProxyArgs({
      url: 'https://grafana.internal/',
      proxyPort: 45123,
      profileDir: '/tmp/at-profile-1'
    });

    expect(args).toContain('--app=https://grafana.internal/');
    expect(args).toContain('--proxy-server=socks5://127.0.0.1:45123');
    expect(args).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(args).toContain('--disable-quic');
    expect(args).toContain('--user-data-dir=/tmp/at-profile-1');
    expect(args).toContain('--no-first-run');
    expect(args).toContain('--no-default-browser-check');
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
        '--app=https://grafana.internal/',
        '--proxy-server=socks5://127.0.0.1:45123',
        '--user-data-dir=/tmp/at-terminal-browser-xyz'
      ]),
      expect.objectContaining({ stdio: 'ignore' })
    );

    child.emit('exit', 0, null);
    await vi.waitFor(() => expect(rmFn).toHaveBeenCalledWith('/tmp/at-terminal-browser-xyz'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
