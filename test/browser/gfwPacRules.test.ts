import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildPacScript } from '../../src/browser/gfwPacRules';

function compilePac(proxyPort: number, mode: 'pac' | 'global' = 'pac') {
  const script = buildPacScript(proxyPort, mode);
  const sandbox: { FindProxyForURL?: (url: string, host: string) => string } = {};
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  if (!sandbox.FindProxyForURL) {
    throw new Error('FindProxyForURL was not defined by PAC script');
  }
  return sandbox.FindProxyForURL;
}

describe('gfwPacRules', () => {
  it('routes GFWList domains, developer/AI sites, and Google TLDs through SOCKS5 while keeping domestic sites DIRECT', () => {
    const find = compilePac(45123, 'pac');

    expect(find('https://www.google.com/search?q=test', 'www.google.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://mail.google.com/', 'mail.google.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://www.google.co.jp/', 'www.google.co.jp')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://www.gstatic.com/og/_/js/app.js', 'www.gstatic.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://www.youtube.com/', 'www.youtube.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://github.com/xwamt/At-Terminal', 'github.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://chatgpt.com/', 'chatgpt.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://claude.ai/', 'claude.ai')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://stackoverflow.com/', 'stackoverflow.com')).toBe('SOCKS5 127.0.0.1:45123');

    expect(find('https://www.baidu.com/', 'www.baidu.com')).toBe('DIRECT');
    expect(find('https://www.taobao.com/', 'www.taobao.com')).toBe('DIRECT');
    expect(find('https://www.bilibili.com/', 'www.bilibili.com')).toBe('DIRECT');
    expect(find('https://www.aliyun.com/', 'www.aliyun.com')).toBe('DIRECT');
    expect(find('http://crl.pki.goog/gsr2/GSR2.crl', 'crl.pki.goog')).toBe('DIRECT');
  });

  it('routes SSH-side private IPs and intranet hostnames through SOCKS5 while never looping the PAC URL', () => {
    const find = compilePac(45123, 'pac');

    expect(find('http://127.0.0.1:45123/proxy.pac', '127.0.0.1')).toBe('DIRECT');
    expect(find('http://127.0.0.1:8080/dashboard', '127.0.0.1')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('http://10.0.1.5:3000/', '10.0.1.5')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('http://172.16.0.10:8848/nacos', '172.16.0.10')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('http://192.168.1.50/', '192.168.1.50')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://grafana.internal/', 'grafana.internal')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('http://jenkins:8080/', 'jenkins')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('http://localhost:3000/', 'localhost')).toBe('SOCKS5 127.0.0.1:45123');
  });

  it('routes all non-self traffic through SOCKS5 in global mode', () => {
    const find = compilePac(45123, 'global');

    expect(find('http://127.0.0.1:45123/proxy.pac', '127.0.0.1')).toBe('DIRECT');
    expect(find('https://www.baidu.com/', 'www.baidu.com')).toBe('SOCKS5 127.0.0.1:45123');
    expect(find('https://www.google.com/', 'www.google.com')).toBe('SOCKS5 127.0.0.1:45123');
  });
});
