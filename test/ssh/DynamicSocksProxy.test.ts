import { connect, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PortForwardClient } from '../../src/ssh/LocalPortForward';
import { DynamicSocksProxy } from '../../src/ssh/DynamicSocksProxy';

function echoClient(): { client: PortForwardClient; forwardOut: ReturnType<typeof vi.fn> } {
  const forwardOut = vi.fn(
    (
      _srcIP: string,
      _srcPort: number,
      _dstIP: string,
      _dstPort: number,
      callback: (error: Error | undefined, channel: PassThrough) => void
    ) => {
      callback(undefined, new PassThrough());
    }
  );
  return { client: { forwardOut } as PortForwardClient, forwardOut };
}

function connectTo(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

function readExact(socket: Socket, expectedBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= expectedBytes) {
        cleanup();
        const combined = Buffer.concat(chunks);
        if (combined.length > expectedBytes) {
          socket.unshift(combined.subarray(expectedBytes));
        }
        resolve(combined.subarray(0, expectedBytes));
      }
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error(`Socket closed after ${total} bytes (expected ${expectedBytes})`));
    };
    const cleanup = (): void => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

const proxies: DynamicSocksProxy[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const proxy of proxies.splice(0)) {
    await proxy.stop();
  }
});

describe('DynamicSocksProxy', () => {
  it('tunnels SOCKS5 domain CONNECT requests through forwardOut without local DNS resolution', async () => {
    const { client, forwardOut } = echoClient();
    const proxy = new DynamicSocksProxy(client);
    proxies.push(proxy);

    const port = await proxy.start();
    const socket = await connectTo(port);
    sockets.push(socket);

    // SOCKS5 greeting: version=5, 1 method, no-auth=0
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    expect(await readExact(socket, 2)).toEqual(Buffer.from([0x05, 0x00]));

    // SOCKS5 CONNECT domain "app.internal:8443"
    const host = Buffer.from('app.internal', 'utf8');
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(8443, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, portBuf]));

    const reply = await readExact(socket, 10);
    expect(reply.subarray(0, 4)).toEqual(Buffer.from([0x05, 0x00, 0x00, 0x01]));
    expect(forwardOut).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Number),
      'app.internal',
      8443,
      expect.any(Function)
    );

    socket.write('GET / HTTP/1.1\r\n\r\n');
    expect((await readExact(socket, 18)).toString('utf8')).toBe('GET / HTTP/1.1\r\n\r\n');
  });

  it('supports SOCKS5 IPv4 and IPv6 CONNECT requests', async () => {
    const { client, forwardOut } = echoClient();
    const proxy = new DynamicSocksProxy(client);
    proxies.push(proxy);
    const port = await proxy.start();

    const v4Socket = await connectTo(port);
    sockets.push(v4Socket);
    v4Socket.write(Buffer.from([0x05, 0x01, 0x00]));
    await readExact(v4Socket, 2);
    v4Socket.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 10, 20, 30, 40, 0x01, 0xbb]));
    const v4Reply = await readExact(v4Socket, 10);
    expect(v4Reply[1]).toBe(0x00);
    expect(forwardOut).toHaveBeenLastCalledWith(expect.any(String), expect.any(Number), '10.20.30.40', 443, expect.any(Function));

    const v6Socket = await connectTo(port);
    sockets.push(v6Socket);
    v6Socket.write(Buffer.from([0x05, 0x01, 0x00]));
    await readExact(v6Socket, 2);
    const v6Bytes = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    v6Socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), v6Bytes, Buffer.from([0x1f, 0x90])]));
    const v6Reply = await readExact(v6Socket, 10);
    expect(v6Reply[1]).toBe(0x00);
    expect(forwardOut).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      '0:0:0:0:0:0:0:1',
      8080,
      expect.any(Function)
    );
  });

  it('supports HTTP CONNECT requests through forwardOut', async () => {
    const { client, forwardOut } = echoClient();
    const proxy = new DynamicSocksProxy(client);
    proxies.push(proxy);
    const port = await proxy.start();

    const socket = await connectTo(port);
    sockets.push(socket);
    socket.write('CONNECT grafana.internal:3000 HTTP/1.1\r\nHost: grafana.internal:3000\r\n\r\n');

    const response = await readExact(socket, 'HTTP/1.1 200 Connection Established\r\n\r\n'.length);
    expect(response.toString('utf8')).toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
    expect(forwardOut).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Number),
      'grafana.internal',
      3000,
      expect.any(Function)
    );

    socket.write('hello-http');
    expect((await readExact(socket, 10)).toString('utf8')).toBe('hello-http');
  });

  it('replies with SOCKS5 error 0x05 and closes socket when forwardOut fails', async () => {
    const client: PortForwardClient = {
      forwardOut: (_srcIP, _srcPort, _dstIP, _dstPort, callback) => {
        callback(new Error('Connection refused'), undefined as never);
      }
    };
    const proxy = new DynamicSocksProxy(client);
    proxies.push(proxy);
    const port = await proxy.start();

    const socket = await connectTo(port);
    sockets.push(socket);
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    await readExact(socket, 2);

    const host = Buffer.from('down.internal', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, Buffer.from([0x00, 0x50])]));
    const reply = await readExact(socket, 10);
    expect(reply.subarray(0, 4)).toEqual(Buffer.from([0x05, 0x05, 0x00, 0x01]));
    await new Promise<void>((resolve) => socket.once('close', () => resolve()));
    expect(proxy.activeConnectionCount()).toBe(0);
  });

  it('rejects unsupported SOCKS5 commands with 0x07', async () => {
    const { client } = echoClient();
    const proxy = new DynamicSocksProxy(client);
    proxies.push(proxy);
    const port = await proxy.start();

    const socket = await connectTo(port);
    sockets.push(socket);
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    await readExact(socket, 2);

    // CMD = 0x03 (UDP ASSOCIATE)
    socket.write(Buffer.from([0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0x00, 0x50]));
    const reply = await readExact(socket, 10);
    expect(reply[1]).toBe(0x07);
    await new Promise<void>((resolve) => socket.once('close', () => resolve()));
  });

  it('stops accepting connections and destroys active tunnels on stop()', async () => {
    const { client } = echoClient();
    const proxy = new DynamicSocksProxy(client);
    proxies.push(proxy);
    const port = await proxy.start();

    const socket = await connectTo(port);
    sockets.push(socket);
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    await readExact(socket, 2);
    socket.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]));
    await readExact(socket, 10);
    await vi.waitFor(() => expect(proxy.activeConnectionCount()).toBe(1));

    await proxy.stop();
    expect(proxy.isActive()).toBe(false);
    expect(proxy.localPort()).toBeUndefined();
    expect(proxy.activeConnectionCount()).toBe(0);
  });

  it('serves GET and HEAD /proxy.pac on the proxy port without calling forwardOut', async () => {
    const { client, forwardOut } = echoClient();
    const proxy = new DynamicSocksProxy(client, {
      getPacScript: (port) => `function FindProxyForURL(){return "SOCKS5 127.0.0.1:${port}";}`
    });
    proxies.push(proxy);
    const port = await proxy.start();

    const getSocket = await connectTo(port);
    sockets.push(getSocket);
    getSocket.write('GET /proxy.pac?t=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve) => {
      getSocket.on('data', (chunk) => chunks.push(chunk));
      getSocket.once('end', resolve);
    });
    const text = Buffer.concat(chunks).toString('utf8');
    expect(text).toContain('HTTP/1.1 200 OK');
    expect(text).toContain('application/x-ns-proxy-autoconfig');
    expect(text).toContain(`SOCKS5 127.0.0.1:${port}`);
    expect(forwardOut).not.toHaveBeenCalled();

    const otherSocket = await connectTo(port);
    sockets.push(otherSocket);
    otherSocket.write('GET /other HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    const errChunks: Buffer[] = [];
    await new Promise<void>((resolve) => {
      otherSocket.on('data', (chunk) => errChunks.push(chunk));
      otherSocket.once('end', resolve);
    });
    expect(Buffer.concat(errChunks).toString('utf8')).toContain('405 Method Not Allowed');
  });
});
