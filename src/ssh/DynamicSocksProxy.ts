import { createServer, type Server, type Socket } from 'node:net';
import type { PortForwardClient } from './LocalPortForward';

const MAX_HANDSHAKE_BYTES = 16 * 1024;
const SOCKS_VERSION = 0x05;
const SOCKS_AUTH_NONE = 0x00;
const SOCKS_AUTH_NO_ACCEPTABLE = 0xff;
const SOCKS_CMD_CONNECT = 0x01;
const SOCKS_ATYP_IPV4 = 0x01;
const SOCKS_ATYP_DOMAIN = 0x03;
const SOCKS_ATYP_IPV6 = 0x04;

const SOCKS_REP_SUCCEEDED = 0x00;
const SOCKS_REP_GENERAL_FAILURE = 0x01;
const SOCKS_REP_CONNECTION_REFUSED = 0x05;
const SOCKS_REP_COMMAND_NOT_SUPPORTED = 0x07;
const SOCKS_REP_ADDRESS_TYPE_NOT_SUPPORTED = 0x08;

export interface DynamicSocksProxyOptions {
  /** Local port to bind; 0 (the default) picks an ephemeral port. */
  localPort?: number;
  /** Bind address; loopback by default so the proxy is never exposed on the LAN. */
  localHost?: string;
  /** Optional PAC script provider served at `GET /proxy.pac` on the same loopback port. */
  getPacScript?: (localPort: number) => string;
}

/**
 * Local dynamic proxy (`-D` style) speaking SOCKS5 (no-auth CONNECT) and HTTP CONNECT
 * on loopback. Each target connection is opened remotely via `client.forwardOut` so DNS
 * for private hostnames resolves on the SSH server side.
 */
export class DynamicSocksProxy {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly client: PortForwardClient,
    private readonly options: DynamicSocksProxyOptions = {}
  ) {}

  /** Resolves with the bound local port once the listener is accepting connections. */
  async start(): Promise<number> {
    if (this.server) {
      throw new Error('The dynamic proxy is already running.');
    }
    const server = createServer(
      {
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 30_000,
        highWaterMark: 256 * 1024
      },
      (socket) => this.handleConnection(socket)
    );
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.options.localPort ?? 0, this.options.localHost ?? '127.0.0.1', resolve);
      });
    } catch (error) {
      this.server = undefined;
      throw error;
    }
    const port = this.localPort();
    if (port === undefined) {
      throw new Error('The dynamic proxy listener reported no bound port.');
    }
    return port;
  }

  localPort(): number | undefined {
    const address = this.server?.address();
    return address !== null && typeof address === 'object' ? address.port : undefined;
  }

  isActive(): boolean {
    return Boolean(this.server?.listening);
  }

  activeConnectionCount(): number {
    return this.sockets.size;
  }

  /** Stops accepting connections and tears down every active proxy tunnel. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());

    let buffer: Buffer = Buffer.alloc(0);
    let state: 'detect' | 'socks-greeting' | 'socks-request' | 'http-connect' | 'tunneling' = 'detect';

    const cleanupHandshake = (): void => {
      socket.off('data', onData);
    };

    const fail = (reply?: Buffer | string): void => {
      cleanupHandshake();
      // A refused handshake is no longer an active proxy connection; release the
      // slot before the (asynchronous) socket close event can report it.
      this.sockets.delete(socket);
      if (reply !== undefined && !socket.destroyed && socket.writable) {
        socket.end(reply, () => socket.destroy());
      } else {
        socket.destroy();
      }
    };

    const openTunnel = (dstHost: string, dstPort: number, trailing: Buffer, protocol: 'socks5' | 'http'): void => {
      state = 'tunneling';
      cleanupHandshake();
      // Stop reading while ssh2 opens the channel so a pipelined client cannot lose
      // bytes that arrive between the handshake and the pipe being attached.
      socket.pause();
      this.client.forwardOut(
        socket.localAddress ?? '127.0.0.1',
        socket.remotePort ?? 0,
        dstHost,
        dstPort,
        (error, channel) => {
          if (error) {
            if (protocol === 'socks5') {
              const code = /refused/i.test(error.message) ? SOCKS_REP_CONNECTION_REFUSED : SOCKS_REP_GENERAL_FAILURE;
              fail(buildSocks5Reply(code));
            } else {
              fail('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
            }
            return;
          }
          if (socket.destroyed) {
            channel.destroy();
            return;
          }
          if (protocol === 'socks5') {
            socket.write(buildSocks5Reply(SOCKS_REP_SUCCEEDED));
          } else {
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          }
          if (trailing.length > 0) {
            channel.write(trailing);
          }
          socket.pipe(channel);
          channel.pipe(socket);
          channel.on('error', () => socket.destroy());
          channel.on('close', () => socket.destroy());
          socket.once('close', () => channel.destroy());
        }
      );
    };

    const processBuffer = (): void => {
      for (;;) {
        if (state === 'detect') {
          if (buffer.length === 0) {
            return;
          }
          state = buffer[0] === SOCKS_VERSION ? 'socks-greeting' : 'http-connect';
        }

        if (state === 'socks-greeting') {
          if (buffer.length < 2) {
            return;
          }
          if (buffer[0] !== SOCKS_VERSION) {
            fail();
            return;
          }
          const methodCount = buffer[1];
          if (buffer.length < 2 + methodCount) {
            return;
          }
          const methods = buffer.subarray(2, 2 + methodCount);
          buffer = buffer.subarray(2 + methodCount);
          if (!methods.includes(SOCKS_AUTH_NONE)) {
            fail(Buffer.from([SOCKS_VERSION, SOCKS_AUTH_NO_ACCEPTABLE]));
            return;
          }
          socket.write(Buffer.from([SOCKS_VERSION, SOCKS_AUTH_NONE]));
          state = 'socks-request';
          continue;
        }

        if (state === 'socks-request') {
          const parsed = parseSocks5Request(buffer);
          if (parsed.kind === 'incomplete') {
            return;
          }
          if (parsed.kind === 'error') {
            fail(parsed.replyCode !== undefined ? buildSocks5Reply(parsed.replyCode) : undefined);
            return;
          }
          buffer = Buffer.alloc(0);
          openTunnel(parsed.host, parsed.port, parsed.trailing, 'socks5');
          return;
        }

        if (state === 'http-connect') {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) {
            return;
          }
          const headerText = buffer.subarray(0, headerEnd).toString('utf8');
          const trailing = buffer.subarray(headerEnd + 4);
          buffer = Buffer.alloc(0);

          const pacMethod = parsePacHttpMethod(headerText);
          if (pacMethod && this.options.getPacScript) {
            const port = this.localPort();
            if (port === undefined) {
              fail('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
              return;
            }
            const pacBody = this.options.getPacScript(port);
            const bodyLength = Buffer.byteLength(pacBody, 'utf8');
            const responseHead =
              'HTTP/1.1 200 OK\r\n' +
              'Content-Type: application/x-ns-proxy-autoconfig; charset=utf-8\r\n' +
              'Cache-Control: no-store\r\n' +
              `Content-Length: ${bodyLength}\r\n` +
              'Connection: close\r\n\r\n';
            cleanupHandshake();
            this.sockets.delete(socket);
            if (!socket.destroyed && socket.writable) {
              socket.end(pacMethod === 'HEAD' ? responseHead : responseHead + pacBody, () => socket.destroy());
            } else {
              socket.destroy();
            }
            return;
          }

          const target = parseHttpConnectTarget(headerText);
          if (!target) {
            fail('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
            return;
          }
          openTunnel(target.host, target.port, trailing, 'http');
          return;
        }

        return;
      }
    };

    const onData = (chunk: Buffer): void => {
      if (state === 'tunneling') {
        return;
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_HANDSHAKE_BYTES) {
        fail();
        return;
      }
      processBuffer();
    };

    socket.on('data', onData);
  }
}

type Socks5RequestParse =
  | { kind: 'incomplete' }
  | { kind: 'error'; replyCode?: number }
  | { kind: 'connect'; host: string; port: number; trailing: Buffer };

function parseSocks5Request(buffer: Buffer): Socks5RequestParse {
  if (buffer.length < 4) {
    return { kind: 'incomplete' };
  }
  if (buffer[0] !== SOCKS_VERSION) {
    return { kind: 'error' };
  }
  const cmd = buffer[1];
  const atyp = buffer[3];

  let offset = 4;
  let host: string;

  if (atyp === SOCKS_ATYP_IPV4) {
    if (buffer.length < offset + 4 + 2) {
      return { kind: 'incomplete' };
    }
    host = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
    offset += 4;
  } else if (atyp === SOCKS_ATYP_DOMAIN) {
    if (buffer.length < offset + 1) {
      return { kind: 'incomplete' };
    }
    const len = buffer[offset];
    offset += 1;
    if (len === 0) {
      return { kind: 'error', replyCode: SOCKS_REP_GENERAL_FAILURE };
    }
    if (buffer.length < offset + len + 2) {
      return { kind: 'incomplete' };
    }
    host = buffer.subarray(offset, offset + len).toString('utf8');
    offset += len;
  } else if (atyp === SOCKS_ATYP_IPV6) {
    if (buffer.length < offset + 16 + 2) {
      return { kind: 'incomplete' };
    }
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      groups.push(buffer.readUInt16BE(offset + i).toString(16));
    }
    host = groups.join(':');
    offset += 16;
  } else {
    return { kind: 'error', replyCode: SOCKS_REP_ADDRESS_TYPE_NOT_SUPPORTED };
  }

  const port = buffer.readUInt16BE(offset);
  offset += 2;
  if (cmd !== SOCKS_CMD_CONNECT) {
    return { kind: 'error', replyCode: SOCKS_REP_COMMAND_NOT_SUPPORTED };
  }
  if (port < 1) {
    return { kind: 'error', replyCode: SOCKS_REP_GENERAL_FAILURE };
  }
  return {
    kind: 'connect',
    host,
    port,
    trailing: buffer.subarray(offset)
  };
}

function parsePacHttpMethod(headerText: string): 'GET' | 'HEAD' | undefined {
  const firstLine = headerText.split('\r\n')[0]?.trim() ?? '';
  const match = /^(GET|HEAD)\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(firstLine);
  if (!match) {
    return undefined;
  }
  const path = match[2].split('?')[0];
  if (path !== '/proxy.pac') {
    return undefined;
  }
  return match[1].toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
}

function parseHttpConnectTarget(headerText: string): { host: string; port: number } | undefined {
  const firstLine = headerText.split('\r\n')[0]?.trim() ?? '';
  const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(firstLine);
  if (!match) {
    return undefined;
  }
  const authority = match[1];
  if (authority.startsWith('[')) {
    const bracketEnd = authority.indexOf(']');
    if (bracketEnd === -1 || authority[bracketEnd + 1] !== ':') {
      return undefined;
    }
    const host = authority.slice(1, bracketEnd);
    const port = Number(authority.slice(bracketEnd + 2));
    return isValidPort(port) && host.length > 0 ? { host, port } : undefined;
  }
  const colon = authority.lastIndexOf(':');
  if (colon <= 0) {
    return undefined;
  }
  const host = authority.slice(0, colon);
  const port = Number(authority.slice(colon + 1));
  return isValidPort(port) && host.length > 0 ? { host, port } : undefined;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function buildSocks5Reply(replyCode: number): Buffer {
  // VER=5, REP, RSV=0, ATYP=1 (IPv4), BND.ADDR=0.0.0.0, BND.PORT=0
  return Buffer.from([SOCKS_VERSION, replyCode, 0x00, SOCKS_ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}
