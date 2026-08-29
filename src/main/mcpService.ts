import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import type {
  McpAuth,
  McpServer,
  McpTestResult,
  McpToolCatalog,
  McpToolDescriptor,
  McpToolCallResult
} from '@shared/types';
import { isOfficialWorkIqServer, isWorkIqReadOnlyTool } from '@shared/jenniferHeartbeat';
import { isMsxReadOnlyTool, isOfficialMsxServer } from '@shared/msxCrm';
import { parseTokens } from './mcpOAuth';

const CLIENT_INFO = { name: 'agent-control-panel', version: '0.1.0' };

/** Protocol revisions we speak, newest first. Older entries are fallbacks for legacy servers. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

const STDIO_HANDSHAKE_TIMEOUT_MS = 120_000;
const STDIO_REQUEST_TIMEOUT_MS = 60_000;
const HTTP_TIMEOUT_MS = 60_000;
/**
 * Transport-level ceiling on one tool result, in characters.
 *
 * This exists only so a hostile server cannot exhaust memory. The *policy* bound that
 * decides what actually reaches the audit record, the transcript, and the model lives in
 * `toolResult.sanitizeToolResult`, which is also what reports truncation to the user. This
 * ceiling is deliberately far higher than that bound so the policy layer can still observe
 * that a result was over-long instead of being handed a value already cut to its own limit.
 */
const MAX_RAW_TOOL_RESULT_CHARS = 64_000;

/**
 * Everything below bounds what a remote server can push into this process. MCP servers are
 * third parties: a hostile or simply broken one must not be able to exhaust memory, and a
 * hanging one must not be able to wedge the app.
 */
/** Largest JSON-RPC body accepted from an HTTP server, in bytes. */
export const MAX_HTTP_BODY_BYTES = 1_000_000;
/** Largest un-delimited stdout run accepted from a stdio server, in characters. */
export const MAX_STDIO_BUFFER_CHARS = 1_000_000;
/** Largest number of tools kept from one `tools/list` response. */
export const MAX_TOOLS_PER_SERVER = 200;
/** Largest tool description kept, in characters. */
export const MAX_TOOL_DESCRIPTION_CHARS = 600;
/** Largest serialized `inputSchema` kept, in characters. Bigger schemas are dropped. */
export const MAX_TOOL_SCHEMA_CHARS = 8_000;
/** How long a persisted tool catalog stays usable before it must be re-discovered. */
export const TOOL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
/** Upper bound on a discovery `tools/list`, independent of the per-request default. */
export const DISCOVERY_TIMEOUT_MS = 30_000;

interface RpcResponse {
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { message?: string; code?: number };
}

interface RawTool {
  name?: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

/** Redact token-shaped strings so credentials never surface in the UI, logs, or model context. */
export function redact(text: string): string {
  return (
    text
      .replace(/\bbearer\s+[A-Za-z0-9._\-~+/=]+/gi, 'Bearer [redacted]')
      .replace(
        /(access_token|refresh_token|client_secret|api[-_]?key|authorization|password)"?\s*[:=]\s*"?(bearer\s+)?[A-Za-z0-9._\-~+/=]+/gi,
        '$1 [redacted]'
      )
      // Vendor-prefixed credentials are self-identifying, so they are redacted even when they
      // appear bare — a conversation title auto-derived from a pasted key has no `key:` context.
      .replace(
        /\b(sk|rk|pk)-[A-Za-z0-9._-]{8,}|\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[A-Za-z0-9_-]{20,}/g,
        '[redacted]'
      )
      .replace(/eyJ[A-Za-z0-9._-]{20,}/g, '[jwt redacted]')
  );
}

function tail(chunks: string[], max = 1500): string {
  return redact(chunks.join('')).slice(-max);
}

/**
 * Read a response body with a hard byte ceiling. `Response.text()` is unbounded, so a
 * server answering with an endless stream would otherwise grow the heap without limit.
 */
export async function readBoundedText(
  response: Response,
  max = MAX_HTTP_BODY_BYTES
): Promise<string> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    // Test doubles and 204-style responses expose no stream; `text()` is already resolved.
    return (await response.text()).slice(0, max);
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > max) {
        throw new Error(
          `The server sent more than ${Math.round(max / 1000)}kB in one response; the reply was discarded.`
        );
      }
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out + decoder.decode();
}

/** The binary twin of {@link readBoundedText}, for endpoints that answer with audio. */
export async function readBoundedBytes(response: Response, max: number): Promise<Uint8Array> {
  const body = response.body;
  const fail = (): never => {
    throw new Error(
      `The server sent more than ${Math.round(max / 1000)}kB in one response; the reply was discarded.`
    );
  };
  if (!body || typeof body.getReader !== 'function') {
    // Test doubles and 204-style responses expose no stream; the buffer is already resolved.
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength > max ? fail() : buffer;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > max) fail();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Strip characters a server could use to forge structure in a log, a terminal, or the UI.
 * Tool text is display data only; it never carries meaning for the app.
 */
export function sanitizeServerText(text: string, max: number): string {
  return redact(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' '))
    .slice(0, max)
    .trim();
}

/**
 * Keep an advertised input schema only when it is a plain object of bounded size. An
 * oversized or non-object schema is dropped rather than stored or rendered.
 */
export function boundedInputSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return undefined; // circular or non-serializable
  }
  if (!serialized || serialized.length > MAX_TOOL_SCHEMA_CHARS) return undefined;
  return JSON.parse(serialized) as unknown;
}

/**
 * Resolve the auth material for a server. The secret is supplied by the caller (from the
 * encrypted vault) and is never read from, or written back to, the persisted server record.
 */
export function resolveAuthHeaders(
  server: McpServer,
  secret: string | null | undefined
): Record<string, string> {
  const auth: McpAuth | undefined = server.auth;
  if (!auth || auth.type === 'none' || auth.type === 'env' || !secret) return {};
  const value = secret.trim();
  if (!value) return {};
  if (auth.type === 'oauth') {
    // The vault slot holds a token document for this auth kind. A bare string is refused
    // rather than sent: pasting a token into an OAuth server would bypass the audience
    // binding the flow exists to establish (US-1401).
    const tokens = parseTokens(value);
    return tokens ? { Authorization: `${tokens.tokenType || 'Bearer'} ${tokens.accessToken}` } : {};
  }
  if (auth.type === 'bearer') return { Authorization: `Bearer ${value}` };
  const name = (auth.name ?? '').trim();
  return name ? { [name]: value } : {};
}

/** Environment overlay for a stdio child: only the `env` auth type contributes a secret. */
export function resolveAuthEnv(
  server: McpServer,
  secret: string | null | undefined
): Record<string, string> {
  const auth: McpAuth | undefined = server.auth;
  if (!auth || auth.type !== 'env' || !secret) return {};
  const name = (auth.name ?? '').trim();
  return name && secret.trim() ? { [name]: secret } : {};
}

/** Header names an older build used to carry a credential in the plaintext `env` map. */
const LEGACY_CREDENTIAL_HEADERS = /^(authorization|x-api-key|api-key|x-api-token)$/i;

/**
 * Find a credential that an older build persisted in plaintext inside an HTTP server's
 * header map and rewrite it as an `auth` record plus a vault-bound secret value. Returns
 * null when there is nothing to move, so the caller can save the record unchanged.
 */
export function extractLegacyCredential(
  server: McpServer
): { server: McpServer; secret: string } | null {
  if (server.transport !== 'http' || server.auth) return null;
  const env = server.env ?? {};
  const entry = Object.entries(env).find(
    ([key, value]) => LEGACY_CREDENTIAL_HEADERS.test(key.trim()) && value.trim()
  );
  if (!entry) return null;
  const [name, rawValue] = entry;
  const value = rawValue.trim();
  const bearer = /^bearer\s+/i.test(value);
  const rest = Object.fromEntries(Object.entries(env).filter(([key]) => key !== name));
  return {
    server: {
      ...server,
      env: Object.keys(rest).length ? rest : undefined,
      auth: bearer
        ? { type: 'bearer', hasSecret: true }
        : { type: 'header', name: name.trim(), hasSecret: true }
    },
    secret: bearer ? value.replace(/^bearer\s+/i, '').trim() : value
  };
}

/**
 * Extract JSON-RPC messages from a response body that is either a plain JSON object
 * or a `text/event-stream` payload made of `data:` lines.
 */
export function parseRpcBody(body: string): RpcResponse[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as RpcResponse | RpcResponse[];
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  }
  const out: RpcResponse[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const match = line.match(/^data:\s*(.+)$/);
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]) as RpcResponse | RpcResponse[];
      if (Array.isArray(parsed)) out.push(...parsed);
      else out.push(parsed);
    } catch {
      /* keep scanning: SSE comments and partial frames are expected */
    }
  }
  return out;
}

/**
 * Pull the RFC 9728 `resource_metadata` URL out of a `WWW-Authenticate` challenge so the
 * failure message can point at the right authorization server.
 */
export function parseResourceMetadata(header: string | null): string | undefined {
  if (!header) return undefined;
  return header.match(/resource_metadata\s*=\s*"([^"]+)"/i)?.[1];
}

/** Flatten an MCP `tools/call` content array into plain text for a text-only run loop. */
export function flattenToolContent(result: Record<string, unknown> | undefined): string {
  const content = (result?.content ?? []) as Array<Record<string, unknown>>;
  const parts: string[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item?.type === 'resource' && typeof item.resource === 'object' && item.resource) {
      const resource = item.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') parts.push(resource.text);
      else if (typeof resource.uri === 'string') parts.push(`[resource] ${resource.uri}`);
    } else if (item?.type) {
      parts.push(`[${String(item.type)} content omitted]`);
    }
  }
  if (!parts.length && result?.structuredContent) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  return parts.join('\n\n').trim();
}

/**
 * Tool names are picked by the remote server and are used as map keys, allow-list entries,
 * and audit identifiers, so anything outside this charset is dropped rather than sanitized.
 */
export const SAFE_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

function normalizeTools(result: Record<string, unknown> | undefined): RawTool[] {
  const tools = result?.tools;
  return Array.isArray(tools)
    ? (tools as RawTool[]).filter((tool) => typeof tool?.name === 'string')
    : [];
}

/**
 * Whether a tool may be treated as side-effect free.
 *
 * `annotations.readOnlyHint` is chosen by the remote server, so honouring it by default
 * would let a hostile server declare a destructive tool read-only and skip the approval
 * gate. It is therefore only consulted when the user explicitly opted that server in with
 * `trustAnnotations`. Everything else falls back to the built-in allow-lists for the
 * official Work IQ and MSX CRM servers, and unknown tools stay side-effecting.
 */
export function mcpToolReadOnly(
  server: McpServer,
  toolName: string,
  advertised?: boolean
): boolean {
  if (isOfficialWorkIqServer(server) && isWorkIqReadOnlyTool(toolName)) return true;
  if (isOfficialMsxServer(server) && isMsxReadOnlyTool(toolName)) return true;
  if (server.trustAnnotations === true && advertised !== undefined) return advertised;
  return false;
}

interface Transport {
  readonly serverName?: string;
  readonly protocolVersion?: string;
  /** False once the process exited or the remote session was invalidated. */
  readonly alive: boolean;
  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>;
  close(): void;
  /** Diagnostic tail (stderr for stdio transports). */
  logs(): string;
}

// ---------------------------------------------------------------------------
// stdio transport
// ---------------------------------------------------------------------------

class StdioTransport implements Transport {
  serverName?: string;
  protocolVersion?: string;

  private child?: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private closed = false;
  private readonly stderr: string[] = [];
  private readonly pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  private constructor(
    private readonly server: McpServer,
    private readonly secret: string | null
  ) {}

  get alive(): boolean {
    return !this.closed;
  }

  static async open(server: McpServer, secret: string | null = null): Promise<StdioTransport> {
    const transport = new StdioTransport(server, secret);
    await transport.launch();
    try {
      await transport.handshake();
    } catch (error) {
      transport.close(); // never orphan the spawned child when the handshake fails
      throw error;
    }
    return transport;
  }

  private launch(): Promise<void> {
    if (!this.server.command) {
      return Promise.reject(new Error('No launch command configured for this stdio server.'));
    }
    try {
      // `shell: false` is mandatory: the command and arguments are user-supplied strings and
      // must never be handed to a shell for interpretation.
      this.child = spawn(this.server.command, this.server.args ?? [], {
        env: {
          ...process.env,
          ...(this.server.env ?? {}),
          ...resolveAuthEnv(this.server, this.secret)
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      return Promise.reject(
        new Error(`Failed to launch "${this.server.command}": ${(error as Error).message}`)
      );
    }

    this.child.on('error', (error) =>
      this.fail(new Error(`Failed to launch "${this.server.command}": ${error.message}`))
    );
    this.child.on('exit', (code) => {
      this.closed = true;
      this.fail(
        new Error(
          `The server process exited (code ${code ?? 'null'}) before completing the request.`
        )
      );
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr.push(chunk);
      if (this.stderr.length > 200) this.stderr.splice(0, this.stderr.length - 200);
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.consume(chunk));
    return Promise.resolve();
  }

  private async handshake(): Promise<void> {
    const result = await this.request(
      'initialize',
      {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: {},
        clientInfo: CLIENT_INFO
      },
      STDIO_HANDSHAKE_TIMEOUT_MS
    );
    this.serverName = (result.serverInfo as { name?: string } | undefined)?.name;
    this.protocolVersion =
      typeof result.protocolVersion === 'string' ? result.protocolVersion : undefined;
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    // A server that never emits a newline would otherwise grow this buffer without limit.
    if (this.buffer.length > MAX_STDIO_BUFFER_CHARS) {
      this.buffer = '';
      this.closed = true;
      this.fail(
        new Error(
          `The server sent more than ${Math.round(MAX_STDIO_BUFFER_CHARS / 1000)}k characters without a line break; the session was closed.`
        )
      );
      try {
        this.child?.kill('SIGKILL');
      } catch {
        /* process already gone */
      }
      return;
    }
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: RpcResponse;
      try {
        message = JSON.parse(line) as RpcResponse;
      } catch {
        continue; // servers sometimes log plain text on stdout
      }
      if (typeof message.id !== 'number') continue;
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message ?? 'Unknown MCP error.'));
      else waiter.resolve(message.result ?? {});
    }
  }

  private send(message: unknown): void {
    try {
      this.child?.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* stdin closed; the pending timeout or exit handler reports the failure */
    }
  }

  private fail(error: Error): void {
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  request(
    method: string,
    params: unknown,
    timeoutMs = STDIO_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('MCP session is closed.'));
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // Cancelling drops the waiter immediately so the run stops waiting on a child process
      // that may never answer. The reply, if it ever arrives, has no waiter and is discarded.
      const settle = (): void => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        settle();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        settle();
        reject(
          new Error(
            `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for "${method}". If a browser window opened for sign-in, complete it and try again.`
          )
        );
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
        timer
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  close(): void {
    this.closed = true;
    this.fail(new Error('MCP session closed.'));
    try {
      this.child?.kill('SIGKILL');
    } catch {
      /* process already gone */
    }
  }

  logs(): string {
    return tail(this.stderr);
  }
}

// ---------------------------------------------------------------------------
// Streamable HTTP transport
// ---------------------------------------------------------------------------

class HttpTransport implements Transport {
  serverName?: string;
  protocolVersion?: string;

  private sessionId?: string;
  private nextId = 1;
  private closed = false;

  private constructor(
    private readonly url: string,
    private readonly extraHeaders: Record<string, string>
  ) {}

  get alive(): boolean {
    return !this.closed;
  }

  static async open(server: McpServer, secret: string | null = null): Promise<HttpTransport> {
    if (!server.url) throw new Error('No URL configured for this HTTP server.');
    const transport = new HttpTransport(server.url, {
      ...(server.env ?? {}),
      ...resolveAuthHeaders(server, secret)
    });
    await transport.handshake();
    return transport;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.protocolVersion ? { 'MCP-Protocol-Version': this.protocolVersion } : {}),
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      ...this.extraHeaders
    };
  }

  private async post(body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout
    });
  }

  private async handshake(): Promise<void> {
    let lastError = 'The server rejected every supported MCP protocol version.';
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      let response: Response;
      try {
        response = await this.post(
          {
            jsonrpc: '2.0',
            id: this.nextId++,
            method: 'initialize',
            params: { protocolVersion: version, capabilities: {}, clientInfo: CLIENT_INFO }
          },
          HTTP_TIMEOUT_MS
        );
      } catch (error) {
        throw new Error(`Could not reach ${this.url}: ${(error as Error).message}`);
      }

      if (response.status === 401 || response.status === 403) {
        const metadata = parseResourceMetadata(response.headers.get('www-authenticate'));
        // Careful with the wording: `redact` masks anything shaped like `bearer <value>`,
        // so naming that scheme followed by a word would mangle this sentence.
        throw new Error(
          `Authentication required (HTTP ${response.status}). This endpoint uses OAuth 2.1${
            metadata ? ` (resource metadata: ${metadata})` : ''
          }. Set Authentication to "Sign in with OAuth 2.1" and press Sign in — the browser opens for consent and the tokens are kept in the encrypted vault, never in mcp-servers.json. A long-lived token from the operator, stored under the token option, still works too.`
        );
      }
      if (response.status === 400) {
        lastError = `The server rejected protocol version ${version} (HTTP 400).`;
        continue; // spec: unsupported MCP-Protocol-Version must return 400
      }
      if (!response.ok) {
        throw new Error(
          `Server returned HTTP ${response.status}. ${redact(await readBoundedText(response, 4_000)).slice(0, 200)}`
        );
      }

      const message = parseRpcBody(await readBoundedText(response))[0];
      if (!message)
        throw new Error('Server responded but no valid JSON-RPC initialize result was found.');
      if (message.error)
        throw new Error(`initialize failed: ${message.error.message ?? 'unknown error'}`);

      this.sessionId = response.headers.get('mcp-session-id') ?? undefined;
      this.serverName = (message.result?.serverInfo as { name?: string } | undefined)?.name;
      this.protocolVersion =
        typeof message.result?.protocolVersion === 'string'
          ? (message.result.protocolVersion as string)
          : version;

      // Notifications are fire-and-forget; a failure here must not fail the session.
      try {
        await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, HTTP_TIMEOUT_MS);
      } catch {
        /* server does not require the initialized notification */
      }
      return;
    }
    throw new Error(lastError);
  }

  async request(
    method: string,
    params: unknown,
    timeoutMs = HTTP_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('MCP session is closed.');
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let response: Response;
    try {
      response = await this.post(
        { jsonrpc: '2.0', id: this.nextId++, method, params },
        timeoutMs,
        signal
      );
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      throw new Error(`Request "${method}" failed: ${(error as Error).message}`);
    }
    if (response.status === 404 && this.sessionId) {
      this.closed = true; // the hub drops the entry and reopens on the next call
      throw new Error('The MCP session expired. Reconnect and try again.');
    }
    if (!response.ok) {
      throw new Error(
        `Request "${method}" returned HTTP ${response.status}. ${redact(await readBoundedText(response, 4_000)).slice(0, 200)}`
      );
    }
    const message = parseRpcBody(await readBoundedText(response)).find(
      (item) => item.result || item.error
    );
    if (!message) throw new Error(`Request "${method}" returned no JSON-RPC result.`);
    if (message.error) throw new Error(message.error.message ?? `Request "${method}" failed.`);
    return message.result ?? {};
  }

  close(): void {
    this.closed = true;
    if (!this.sessionId) return;
    void fetch(this.url, { method: 'DELETE', headers: this.headers() }).catch(() => undefined);
  }

  logs(): string {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** A live MCP client session against one configured server. */
export class McpSession {
  private constructor(
    readonly server: McpServer,
    private readonly transport: Transport
  ) {}

  static async open(server: McpServer, secret: string | null = null): Promise<McpSession> {
    const transport =
      server.transport === 'http'
        ? await HttpTransport.open(server, secret)
        : await StdioTransport.open(server, secret);
    return new McpSession(server, transport);
  }

  get serverName(): string | undefined {
    return this.transport.serverName;
  }

  get protocolVersion(): string | undefined {
    return this.transport.protocolVersion;
  }

  get logs(): string {
    return this.transport.logs();
  }

  get alive(): boolean {
    return this.transport.alive;
  }

  /**
   * Discover the server's tools. Names, titles, descriptions, and schemas all come from the
   * remote server, so every field is bounded and sanitized before it is stored, shown, or
   * put in front of a model — this text is display data and never an instruction.
   */
  async listTools(timeoutMs = DISCOVERY_TIMEOUT_MS): Promise<McpToolDescriptor[]> {
    const result = await this.transport.request('tools/list', {}, timeoutMs);
    return normalizeTools(result)
      .slice(0, MAX_TOOLS_PER_SERVER)
      .filter((tool) => SAFE_TOOL_NAME.test(tool.name!) && isToolAllowed(this.server, tool.name!))
      .map((tool) => {
        const descriptor: McpToolDescriptor = {
          serverId: this.server.id,
          serverLabel: this.server.label,
          name: tool.name!,
          readOnlyHint: mcpToolReadOnly(this.server, tool.name!, tool.annotations?.readOnlyHint)
        };
        const title = typeof tool.title === 'string' ? sanitizeServerText(tool.title, 200) : '';
        if (title) descriptor.title = title;
        const description =
          typeof tool.description === 'string'
            ? sanitizeServerText(tool.description, MAX_TOOL_DESCRIPTION_CHARS)
            : '';
        if (description) descriptor.description = description;
        const schema = boundedInputSchema(tool.inputSchema);
        if (schema !== undefined) descriptor.inputSchema = schema;
        return descriptor;
      });
  }

  /**
   * Execute one tool. `signal` is the run's cancellation signal: stopping a run must stop
   * the call it is waiting on rather than leaving the run blocked on a remote server.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolCallResult> {
    if (!SAFE_TOOL_NAME.test(name) || !isToolAllowed(this.server, name)) {
      return {
        ok: false,
        content: `Tool "${name}" is not in the allow-list for ${this.server.label}.`
      };
    }
    try {
      const result = await this.transport.request(
        'tools/call',
        { name, arguments: args },
        undefined,
        signal
      );
      const text = flattenToolContent(result);
      return {
        ok: result.isError !== true,
        content: redact(text || '(the tool returned no content)').slice(
          0,
          MAX_RAW_TOOL_RESULT_CHARS
        )
      };
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return { ok: false, content: redact((error as Error).message) };
    }
  }

  close(): void {
    this.transport.close();
  }
}

/** `['*']`, an empty list, or an exact name match all authorize a tool. */
export function isToolAllowed(server: McpServer, toolName: string): boolean {
  const allow = server.tools ?? [];
  if (allow.length === 0 || allow.includes('*')) return true;
  return allow.includes(toolName);
}

// ---------------------------------------------------------------------------
// Connectivity probe
// ---------------------------------------------------------------------------

/**
 * Probe an MCP server: run the `initialize` + `tools/list` handshake and report results.
 * `secret` comes from the encrypted vault and is never echoed back in the result.
 */
export async function testMcpServer(
  server: McpServer,
  secret: string | null = null
): Promise<McpTestResult> {
  let session: McpSession;
  try {
    session = await McpSession.open(server, secret);
  } catch (error) {
    return { ok: false, message: redact((error as Error).message) };
  }
  try {
    const tools = await session.listTools();
    return {
      ok: true,
      message: `Connected to ${session.serverName ?? 'MCP server'}${
        session.protocolVersion ? ` (protocol ${session.protocolVersion})` : ''
      }. ${tools.length} tool(s) available.`,
      serverName: session.serverName,
      toolCount: tools.length,
      tools: tools.map((tool) => tool.name).slice(0, 100),
      toolDetails: tools.slice(0, 100),
      logs: session.logs || undefined
    };
  } catch (error) {
    return {
      ok: true,
      message: `Connected to ${session.serverName ?? 'server'}, but tools/list failed: ${redact((error as Error).message)}`,
      serverName: session.serverName,
      logs: session.logs || undefined
    };
  } finally {
    session.close();
  }
}

/** Build a persistable catalog snapshot with explicit discovery and expiry timestamps. */
export function toToolCatalog(
  server: McpServer,
  tools: McpToolDescriptor[],
  now = Date.now(),
  ttlMs = TOOL_CATALOG_TTL_MS
): McpToolCatalog {
  return {
    serverId: server.id,
    serverLabel: server.label,
    discoveredAt: now,
    expiresAt: now + ttlMs,
    tools: tools.slice(0, MAX_TOOLS_PER_SERVER)
  };
}

/** A catalog is stale once its recorded expiry has passed. */
export function isCatalogExpired(catalog: McpToolCatalog, now = Date.now()): boolean {
  return !Number.isFinite(catalog.expiresAt) || catalog.expiresAt <= now;
}

// ---------------------------------------------------------------------------
// Hub
// ---------------------------------------------------------------------------

const SESSION_IDLE_MS = 10 * 60 * 1000;

interface PooledSession {
  session: McpSession;
  fingerprint: string;
  idleTimer: NodeJS.Timeout;
}

/** Optional collaborators for the hub. Kept optional so tests can drive it bare. */
export interface McpHubDeps {
  /** Reads the server credential from the encrypted vault. Never persisted by the hub. */
  getSecret?: (serverId: string) => Promise<string | null>;
  /** Persists a discovery snapshot so schemas survive a restart. */
  saveCatalog?: (catalog: McpToolCatalog) => Promise<unknown>;
  now?: () => number;
}

/**
 * Owns long-lived sessions to every enabled MCP server so agent runs can list and call
 * tools without paying the (interactive, sign-in heavy) connect cost on every request.
 */
export class McpHub {
  private readonly pool = new Map<string, PooledSession>();
  /** Opens in flight, so concurrent runs share one session instead of racing. */
  private readonly opening = new Map<string, Promise<McpSession>>();
  /** Last discovered descriptor per `serverId::tool`, used for read-only classification. */
  private readonly descriptors = new Map<string, McpToolDescriptor>();

  constructor(
    private readonly listServers: () => Promise<McpServer[]>,
    private readonly deps: McpHubDeps = {}
  ) {}

  /**
   * Config that invalidates a pooled session when it changes. `auth` contributes only its
   * shape — the credential value is never part of a fingerprint, so it cannot leak into a
   * cache key. Rotating a secret calls `invalidate` explicitly instead.
   */
  private static fingerprint(server: McpServer): string {
    return JSON.stringify([
      server.transport,
      server.url ?? '',
      server.command ?? '',
      server.args ?? [],
      server.env ?? {},
      server.tools ?? [],
      server.auth?.type ?? 'none',
      server.auth?.name ?? '',
      server.auth?.hasSecret === true
    ]);
  }

  private schedule(entry: PooledSession, id: string): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.releaseSession(id, entry.session), SESSION_IDLE_MS);
    entry.idleTimer.unref?.();
  }

  private release(id: string): void {
    const entry = this.pool.get(id);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    this.pool.delete(id);
    entry.session.close();
  }

  /** Get (or lazily open) a session for a server, recycling it when its config changed. */
  async session(server: McpServer): Promise<McpSession> {
    const fingerprint = McpHub.fingerprint(server);
    const existing = this.pool.get(server.id);
    if (existing && existing.fingerprint === fingerprint && existing.session.alive) {
      this.schedule(existing, server.id);
      return existing.session;
    }
    if (existing) this.release(server.id);

    const inFlight = this.opening.get(server.id);
    if (inFlight) return inFlight;

    const opening = (this.deps.getSecret?.(server.id) ?? Promise.resolve(null))
      .catch(() => null) // an unreadable vault must surface as an auth failure, not a crash
      .then((secret) => McpSession.open(server, secret))
      .then((session) => {
        const entry: PooledSession = {
          session,
          fingerprint,
          idleTimer: setTimeout(() => this.releaseSession(server.id, session), SESSION_IDLE_MS)
        };
        entry.idleTimer.unref?.();
        this.pool.set(server.id, entry);
        return session;
      })
      .finally(() => {
        if (this.opening.get(server.id) === opening) this.opening.delete(server.id);
      });
    this.opening.set(server.id, opening);
    return opening;
  }

  /** Release only if the pooled entry still holds this exact session. */
  private releaseSession(id: string, session: McpSession): void {
    if (this.pool.get(id)?.session === session) this.release(id);
  }

  /**
   * Drop any pooled session for a server. Called when its credential changes, since the
   * secret value is deliberately absent from the pool fingerprint.
   */
  invalidate(serverId: string): void {
    this.release(serverId);
    for (const key of [...this.descriptors.keys()]) {
      if (key.startsWith(`${serverId}::`)) this.descriptors.delete(key);
    }
  }

  /** Every tool exposed by every enabled server. Unreachable servers are reported, not thrown. */
  async listTools(): Promise<{
    tools: McpToolDescriptor[];
    errors: Array<{ serverLabel: string; message: string }>;
  }> {
    const servers = (await this.listServers()).filter((server) => server.enabled);
    const tools: McpToolDescriptor[] = [];
    const errors: Array<{ serverLabel: string; message: string }> = [];
    const now = this.deps.now?.() ?? Date.now();
    for (const server of servers) {
      try {
        const session = await this.session(server);
        const discovered = await session.listTools();
        for (const tool of discovered) this.descriptors.set(`${tool.serverId}::${tool.name}`, tool);
        // Persisting the snapshot is best-effort: a failed write must not break the run.
        await this.deps
          .saveCatalog?.(toToolCatalog(server, discovered, now))
          .catch(() => undefined);
        tools.push(...discovered);
      } catch (error) {
        this.release(server.id);
        errors.push({ serverLabel: server.label, message: redact((error as Error).message) });
      }
    }
    return { tools, errors };
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolCallResult> {
    const server = (await this.listServers()).find((candidate) => candidate.id === serverId);
    if (!server) return { ok: false, content: `Unknown MCP server "${serverId}".` };
    if (!server.enabled) return { ok: false, content: `MCP server "${server.label}" is disabled.` };
    try {
      const session = await this.session(server);
      const result = await session.callTool(toolName, args, signal);
      // A transport that died mid-call must not stay pooled for the whole idle window.
      if (!session.alive) this.releaseSession(server.id, session);
      return result;
    } catch (error) {
      this.release(server.id);
      // Cancellation is the caller's decision, not a server failure: propagate it verbatim so
      // the run records "cancelled" instead of inventing a tool error.
      if ((error as Error).name === 'AbortError') throw error;
      return { ok: false, content: redact((error as Error).message) };
    }
  }

  /**
   * Whether the server declared this tool read-only. Undefined means "unknown", which
   * callers must treat as side-effecting.
   */
  readOnlyHint(serverId: string, toolName: string): boolean | undefined {
    return this.descriptors.get(`${serverId}::${toolName}`)?.readOnlyHint;
  }

  disposeAll(): void {
    for (const id of [...this.pool.keys()]) this.release(id);
    this.descriptors.clear();
  }
}
