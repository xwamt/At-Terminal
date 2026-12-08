import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import type { z } from 'zod';
import {
  AT_SERIES_PROTOCOL_VERSION,
  AT_SERIES_TOKEN_HEADER,
  BRIDGE_HOST,
  BRIDGE_MAX_BODY_BYTES,
  createBridgeToken,
  FsBridgePublisher,
  timingSafeEqualToken,
  type BridgeTargetSummary,
  type HostApp
} from '@at-series/mcp-hub';
import type { AgentToolService } from '../agent/AgentToolService';
import { formatError } from '../utils/errors';
import {
  sftpCreateFileBridgeSchema,
  sftpDeleteBridgeSchema,
  sftpEditFileBridgeSchema,
  sftpListDirectoryBridgeSchema,
  sftpPathBridgeSchema,
  sftpReadFileBridgeSchema,
  sftpRenameBridgeSchema,
  sftpWriteFileBridgeSchema,
  runRemoteCommandBridgeSchema
} from './bridgeSchemas';
import {
  AT_TERMINAL_PLUGIN_DISPLAY_NAME,
  BRIDGE_TOKEN_HEADER
} from './BridgeProtocol';
import { AT_TERMINAL_PLUGIN_ID, AT_TERMINAL_TOOL_CATALOG } from './toolCatalog';

/** Heartbeat cadence for `~/.at-series` registry freshness (protocol: ≤30s). */
const BRIDGE_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Node defaults these to 60s/300s, which is a long time to let an unidentified local
 * process hold a socket against the extension host. Every legitimate peer is on
 * loopback, so seconds are generous.
 */
const BRIDGE_HEADERS_TIMEOUT_MS = 10_000;
const BRIDGE_REQUEST_TIMEOUT_MS = 30_000;

export interface BridgeServerOptions {
  service: AgentToolService;
  home?: string;
  hostApp: HostApp;
  pluginVersion?: string;
}

export interface BridgeHandlerDependencies {
  service: AgentToolService;
  token: string;
  bridgeId: string;
  hostApp: HostApp;
  pluginVersion: string;
  pluginDisplayName?: string;
}

export interface BridgeRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body?: string;
  /** Aborted when the HTTP client disconnects before the response is complete. */
  signal?: AbortSignal;
}

export interface BridgeResponse {
  status: number;
  body: unknown;
}

const DEFAULT_PLUGIN_VERSION = '0.0.0';

export class BridgeServer {
  private server: Server | undefined;
  private token = '';
  private port: number | undefined;
  private publisher: FsBridgePublisher | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private readonly bridgeId = randomUUID();
  private readonly service: AgentToolService;
  private readonly home: string;
  private readonly hostApp: HostApp;
  private readonly pluginVersion: string;

  constructor(options: BridgeServerOptions) {
    this.service = options.service;
    this.home = options.home ?? homedir();
    this.hostApp = options.hostApp;
    this.pluginVersion = options.pluginVersion ?? DEFAULT_PLUGIN_VERSION;
  }

  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    this.token = createBridgeToken();
    this.server = createBridgeHttpServer({
      service: this.service,
      token: this.token,
      bridgeId: this.bridgeId,
      hostApp: this.hostApp,
      pluginVersion: this.pluginVersion
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, BRIDGE_HOST, () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to start AT Terminal MCP bridge.');
    }
    this.port = address.port;

    const connectedTargets = await readConnectedTargets(this.service);
    const publisher = new FsBridgePublisher({
      bridgeId: this.bridgeId,
      hostApp: this.hostApp,
      home: this.home
    });
    this.publisher = publisher;
    await publisher.publish({
      protocolVersion: AT_SERIES_PROTOCOL_VERSION,
      bridgeId: this.bridgeId,
      pluginId: AT_TERMINAL_PLUGIN_ID,
      pluginDisplayName: AT_TERMINAL_PLUGIN_DISPLAY_NAME,
      pluginVersion: this.pluginVersion,
      hostApp: this.hostApp,
      port: address.port,
      token: this.token,
      pid: process.pid,
      updatedAt: Date.now(),
      tools: AT_TERMINAL_TOOL_CATALOG,
      capabilities: { connectedTargets }
    });
    this.heartbeatTimer = setInterval(() => {
      void this.tickHeartbeat();
    }, BRIDGE_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  async dispose(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    const publisher = this.publisher;
    this.publisher = undefined;
    if (publisher) {
      await publisher.unpublish();
    }
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /**
   * Republish `capabilities.connectedTargets` right now instead of waiting for the next
   * 30s heartbeat. Hub election reads this count, so a terminal the user just connected
   * (or disconnected) must not stay invisible for up to a full heartbeat window.
   * Safe to call before `start()` or after `dispose()` — it is a no-op then.
   */
  async refreshCapabilities(): Promise<void> {
    await this.tickHeartbeat();
  }

  private async tickHeartbeat(): Promise<void> {
    const publisher = this.publisher;
    if (!publisher) {
      return;
    }
    try {
      const connectedTargets = await readConnectedTargets(this.service);
      await publisher.heartbeat({ capabilities: { connectedTargets } });
    } catch {
      // Best-effort; next interval retries.
    }
  }
}

async function readConnectedTargets(service: AgentToolService): Promise<number> {
  try {
    const context = await service.getTerminalContext();
    return Array.isArray(context?.connectedTerminals)
      ? context.connectedTerminals.length
      : 0;
  } catch {
    return 0;
  }
}

export function createBridgeRequestHandler(dependencies: BridgeHandlerDependencies) {
  const pluginDisplayName = dependencies.pluginDisplayName ?? AT_TERMINAL_PLUGIN_DISPLAY_NAME;

  return async (request: BridgeRequest): Promise<BridgeResponse> => {
    try {
      if (!isAuthorized(request.headers, dependencies.token)) {
        return bridgeError(401, 'UNAUTHORIZED', 'Unauthorized MCP bridge request.');
      }

      const path = normalizePath(request.path);
      const method = request.method.toUpperCase();

      if (path === '/health' && (method === 'GET' || method === 'POST')) {
        return json(200, await buildHealthResponse(dependencies, pluginDisplayName));
      }

      if (path === '/tools' && method === 'GET') {
        return json(200, {
          protocolVersion: AT_SERIES_PROTOCOL_VERSION,
          tools: AT_TERMINAL_TOOL_CATALOG
        });
      }

      if (path === '/invoke' && method === 'POST') {
        return await handleInvoke(dependencies, request.body, request.signal);
      }

      if (method !== 'GET' && method !== 'POST') {
        return bridgeError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
      }

      return bridgeError(404, 'NOT_FOUND', 'Unknown AT Terminal MCP bridge endpoint.');
    } catch (error) {
      return bridgeError(
        500,
        'INTERNAL_ERROR',
        error instanceof Error ? error.message : String(error)
      );
    }
  };
}

async function buildHealthTargets(service: AgentToolService): Promise<{
  connectedCount: number;
  targets: BridgeTargetSummary[];
}> {
  let connectedTerminals: Array<{
    terminalId: string;
    serverId?: string;
    label?: string;
    host?: string;
    port?: number;
    username?: string;
    focused?: boolean;
    default?: boolean;
  }> = [];
  try {
    const context = await service.getTerminalContext();
    connectedTerminals = Array.isArray(context?.connectedTerminals) ? context.connectedTerminals : [];
  } catch {
    connectedTerminals = [];
  }

  const connectedServerIds = new Set<string>();
  const targets: BridgeTargetSummary[] = [];
  for (const t of connectedTerminals) {
    if (!t || typeof t.terminalId !== 'string' || t.terminalId.length === 0) {
      continue;
    }
    if (typeof t.serverId === 'string' && t.serverId.length > 0) {
      connectedServerIds.add(t.serverId);
    }
    const meta: Record<string, string> = {};
    if (t.serverId) meta.serverId = t.serverId;
    if (t.username) meta.username = t.username;
    targets.push({
      id: t.terminalId,
      name: t.label || t.terminalId,
      kind: 'ssh',
      state: 'connected',
      ...(t.host && typeof t.port === 'number' ? { endpoint: `${t.host}:${t.port}` } : {}),
      ...(t.focused || t.default ? { active: true } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {})
    });
  }

  // Also include authorized static SSH servers not currently connected.
  if (typeof service.listServers === 'function') {
    try {
      const listed = await service.listServers();
      for (const s of listed?.servers ?? []) {
        if (!s || typeof s.id !== 'string' || connectedServerIds.has(s.id)) {
          continue;
        }
        targets.push({
          id: s.id,
          name: s.label || s.id,
          kind: 'ssh',
          state: 'configured',
          ...(s.host && typeof s.port === 'number' ? { endpoint: `${s.host}:${s.port}` } : {}),
          ...(s.username ? { meta: { username: s.username } } : {})
        });
      }
    } catch {
      // Best-effort configured list; never break /health.
    }
  }

  return { connectedCount: connectedTerminals.length, targets };
}

async function buildHealthResponse(
  dependencies: BridgeHandlerDependencies,
  pluginDisplayName: string
) {
  const { connectedCount, targets } = await buildHealthTargets(dependencies.service);

  return {
    ok: true,
    protocolVersion: AT_SERIES_PROTOCOL_VERSION,
    bridgeId: dependencies.bridgeId,
    pluginId: AT_TERMINAL_PLUGIN_ID,
    pluginDisplayName,
    pluginVersion: dependencies.pluginVersion,
    hostApp: dependencies.hostApp,
    pid: process.pid,
    updatedAt: Date.now(),
    connectedTargets: connectedCount,
    toolCount: AT_TERMINAL_TOOL_CATALOG.length,
    targets
  };
}

async function handleInvoke(
  dependencies: BridgeHandlerDependencies,
  body: string | undefined,
  signal?: AbortSignal
): Promise<BridgeResponse> {
  let raw: unknown = {};
  if (body) {
    try {
      raw = JSON.parse(body);
    } catch {
      return bridgeError(400, 'BAD_REQUEST', 'Invalid JSON body.');
    }
  }

  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    typeof (raw as { name?: unknown }).name !== 'string' ||
    typeof (raw as { arguments?: unknown }).arguments !== 'object' ||
    (raw as { arguments?: unknown }).arguments === null ||
    Array.isArray((raw as { arguments?: unknown }).arguments)
  ) {
    return bridgeError(400, 'BAD_REQUEST', 'Expected { name: string, arguments: object }.');
  }

  const name = (raw as { name: string }).name;
  const args = (raw as { arguments: Record<string, unknown> }).arguments;

  try {
    const result = await dispatchTool(dependencies.service, name, args, signal);
    if (!result.ok) {
      return result.response;
    }
    return json(200, { ok: true, name, result: result.value });
  } catch (error) {
    if (error instanceof Error && USER_CANCELLED_MESSAGES.has(error.message)) {
      return bridgeError(499, 'USER_CANCELLED', error.message);
    }
    throw error;
  }
}

const USER_CANCELLED_MESSAGES = new Set([
  'Remote command was cancelled.',
  'SFTP write was cancelled.',
  'SFTP delete was cancelled.'
]);

async function dispatchTool(
  service: AgentToolService,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ ok: true; value: unknown } | { ok: false; response: BridgeResponse }> {
  switch (name) {
    case 'list_ssh_servers':
      return { ok: true, value: await service.listServers() };
    case 'get_terminal_context':
      return { ok: true, value: await service.getTerminalContext() };
    case 'run_remote_command': {
      const parsed = parseArgsWithSchema(args, runRemoteCommandBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      const command = parsed.data.command.trim();
      if (!command) {
        return {
          ok: false,
          response: bridgeError(422, 'VALIDATION_ERROR', 'Remote command cannot be empty.')
        };
      }
      return {
        ok: true,
        value: await service.runRemoteCommand({ ...parsed.data, command, signal })
      };
    }
    case 'sftp_list_directory': {
      const parsed = parseArgsWithSchema(args, sftpListDirectoryBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpListDirectory(parsed.data) };
    }
    case 'sftp_stat_path': {
      const parsed = parseArgsWithSchema(args, sftpPathBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpStatPath(parsed.data) };
    }
    case 'sftp_read_file': {
      const parsed = parseArgsWithSchema(args, sftpReadFileBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpReadFile(parsed.data) };
    }
    case 'sftp_write_file': {
      const parsed = parseArgsWithSchema(args, sftpWriteFileBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpWriteFile(parsed.data) };
    }
    case 'sftp_edit_file': {
      const parsed = parseArgsWithSchema(args, sftpEditFileBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpEditFile(parsed.data) };
    }
    case 'sftp_create_file': {
      const parsed = parseArgsWithSchema(args, sftpCreateFileBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpCreateFile(parsed.data) };
    }
    case 'sftp_create_directory': {
      const parsed = parseArgsWithSchema(args, sftpPathBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpCreateDirectory(parsed.data) };
    }
    case 'sftp_rename': {
      const parsed = parseArgsWithSchema(args, sftpRenameBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpRename(parsed.data) };
    }
    case 'sftp_delete': {
      const parsed = parseArgsWithSchema(args, sftpDeleteBridgeSchema);
      if (!parsed.ok) {
        return { ok: false, response: bridgeError(422, 'VALIDATION_ERROR', parsed.error) };
      }
      return { ok: true, value: await service.sftpDelete(parsed.data) };
    }
    default:
      return {
        ok: false,
        response: bridgeError(404, 'NOT_FOUND', `Unknown tool: ${name}`)
      };
  }
}

export function parseBodyWithSchema<T>(
  body: string | undefined,
  schema: z.ZodType<T>
): { ok: true; data: T } | { ok: false; error: string } {
  let raw: unknown = {};
  if (body) {
    try {
      raw = JSON.parse(body);
    } catch {
      return { ok: false, error: 'Invalid JSON body.' };
    }
  }
  return parseArgsWithSchema(raw, schema);
}

function parseArgsWithSchema<T>(
  raw: unknown,
  schema: z.ZodType<T>
): { ok: true; data: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ')
    };
  }
  return { ok: true, data: parsed.data };
}

export async function readLimitedBody(
  request: AsyncIterable<Buffer | string> | Iterable<Buffer | string>,
  maxBytes: number
): Promise<{ ok: true; body: string } | { ok: false; status: 413; error: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      return { ok: false, status: 413, error: `Request body exceeds ${maxBytes} bytes.` };
    }
    chunks.push(buf);
  }
  return { ok: true, body: Buffer.concat(chunks).toString('utf8') };
}

/**
 * Protocol v1 §7.2 requires constant-time comparison, and `timingSafeEqualToken` also
 * refuses to match a blank token — a bridge that failed to mint one must stay closed
 * rather than accept an empty header.
 */
function isAuthorized(
  headers: Record<string, string | string[] | undefined>,
  token: string
): boolean {
  const series = headerValue(headers, AT_SERIES_TOKEN_HEADER);
  if (timingSafeEqualToken(series ?? '', token)) {
    return true;
  }
  const legacy = headerValue(headers, BRIDGE_TOKEN_HEADER);
  return timingSafeEqualToken(legacy ?? '', token);
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function normalizePath(path: string): string {
  const withoutQuery = path.split('?')[0] ?? path;
  return withoutQuery.length > 0 ? withoutQuery : '/';
}

function json(status: number, body: unknown): BridgeResponse {
  return { status, body };
}

function bridgeError(
  status: number,
  code: string,
  message: string,
  details?: unknown
): BridgeResponse {
  return {
    status,
    body: {
      error: details === undefined ? { code, message } : { code, message, details }
    }
  };
}

/**
 * Builds the loopback HTTP server for a bridge. Kept separate from `BridgeServer` so the
 * transport-level guarantees (reject before buffering, bounded socket lifetime) are
 * reachable without publishing a registry record.
 */
export function createBridgeHttpServer(dependencies: BridgeHandlerDependencies): Server {
  const handler = createBridgeRequestHandler(dependencies);
  const server = createServer((request, response) => {
    void handleNodeRequest(handler, request, response, dependencies.token);
  });
  server.headersTimeout = BRIDGE_HEADERS_TIMEOUT_MS;
  server.requestTimeout = BRIDGE_REQUEST_TIMEOUT_MS;
  return server;
}

async function handleNodeRequest(
  handler: ReturnType<typeof createBridgeRequestHandler>,
  request: IncomingMessage,
  response: ServerResponse,
  token: string
): Promise<void> {
  // An MCP client pressing Stop closes the HTTP request before the tool finishes. Abort
  // the in-flight tool so the remote command is terminated instead of running to timeout.
  const controller = new AbortController();
  response.once('close', () => {
    if (!response.writableEnded) {
      controller.abort();
    }
  });
  try {
    // Headers are enough to authenticate, so answering here keeps an unauthenticated
    // caller from making the extension host buffer BRIDGE_MAX_BODY_BYTES per socket.
    // The remaining upload is discarded by Node rather than accumulated, and
    // `requestTimeout` bounds how long the caller can keep dribbling it.
    if (!isAuthorized(request.headers, token)) {
      response.statusCode = 401;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'Unauthorized MCP bridge request.' }
        })
      );
      return;
    }
    const limited = await readLimitedBody(request, BRIDGE_MAX_BODY_BYTES);
    if (!limited.ok) {
      response.statusCode = limited.status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(
        JSON.stringify({
          error: { code: 'PAYLOAD_TOO_LARGE', message: limited.error }
        })
      );
      return;
    }
    const result = await handler({
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers: request.headers,
      body: limited.body,
      signal: controller.signal
    });
    response.statusCode = result.status;
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.end(JSON.stringify(result.body));
  } catch (error) {
    response.statusCode = 500;
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.end(
      JSON.stringify({
        error: { code: 'INTERNAL_ERROR', message: formatError(error) }
      })
    );
  }
}
