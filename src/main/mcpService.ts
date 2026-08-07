import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import type { McpServer, McpTestResult, McpToolDescriptor, McpToolCallResult } from '@shared/types';
import { isOfficialWorkIqServer, isWorkIqReadOnlyTool } from '@shared/jenniferHeartbeat';

const CLIENT_INFO = { name: 'agent-control-panel', version: '0.1.0' };

/** Protocol revisions we speak, newest first. Older entries are fallbacks for legacy servers. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

const STDIO_HANDSHAKE_TIMEOUT_MS = 120_000;
const STDIO_REQUEST_TIMEOUT_MS = 60_000;
const HTTP_TIMEOUT_MS = 60_000;
const MAX_TOOL_RESULT_CHARS = 8_000;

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
  return text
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
    .replace(/eyJ[A-Za-z0-9._-]{20,}/g, '[jwt redacted]');
}

function tail(chunks: string[], max = 1500): string {
  return redact(chunks.join('')).slice(-max);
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

function normalizeTools(result: Record<string, unknown> | undefined): RawTool[] {
  const tools = result?.tools;
  return Array.isArray(tools)
    ? (tools as RawTool[]).filter((tool) => typeof tool?.name === 'string')
    : [];
}

export function mcpToolReadOnly(
  server: McpServer,
  toolName: string,
  advertised?: boolean
): boolean {
  if (advertised !== undefined) return advertised;
  return isOfficialWorkIqServer(server) && isWorkIqReadOnlyTool(toolName);
}

interface Transport {
  readonly serverName?: string;
  readonly protocolVersion?: string;
  /** False once the process exited or the remote session was invalidated. */
  readonly alive: boolean;
  request(method: string, params: unknown, timeoutMs?: number): Promise<Record<string, unknown>>;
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

  private constructor(private readonly server: McpServer) {}

  get alive(): boolean {
    return !this.closed;
  }

  static async open(server: McpServer): Promise<StdioTransport> {
    const transport = new StdioTransport(server);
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
      this.child = spawn(this.server.command, this.server.args ?? [], {
        env: { ...process.env, ...(this.server.env ?? {}) },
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
    timeoutMs = STDIO_REQUEST_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('MCP session is closed.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for "${method}". If a browser window opened for sign-in, complete it and try again.`
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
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

  static async open(server: McpServer): Promise<HttpTransport> {
    if (!server.url) throw new Error('No URL configured for this HTTP server.');
    const transport = new HttpTransport(server.url, server.env ?? {});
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

  private async post(body: unknown, timeoutMs: number): Promise<Response> {
    return fetch(this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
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
        throw new Error(
          `Authentication required (HTTP ${response.status}). This endpoint uses Entra ID / OAuth 2.1${
            metadata ? ` (resource metadata: ${metadata})` : ''
          }. The app cannot run the interactive OAuth flow for HTTP servers yet — use the server's stdio command instead, or paste a bearer token in the Headers field as "Authorization=Bearer <token>".`
        );
      }
      if (response.status === 400) {
        lastError = `The server rejected protocol version ${version} (HTTP 400).`;
        continue; // spec: unsupported MCP-Protocol-Version must return 400
      }
      if (!response.ok) {
        throw new Error(
          `Server returned HTTP ${response.status}. ${redact(await response.text()).slice(0, 200)}`
        );
      }

      const message = parseRpcBody(await response.text())[0];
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
    timeoutMs = HTTP_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('MCP session is closed.');
    let response: Response;
    try {
      response = await this.post({ jsonrpc: '2.0', id: this.nextId++, method, params }, timeoutMs);
    } catch (error) {
      throw new Error(`Request "${method}" failed: ${(error as Error).message}`);
    }
    if (response.status === 404 && this.sessionId) {
      this.closed = true; // the hub drops the entry and reopens on the next call
      throw new Error('The MCP session expired. Reconnect and try again.');
    }
    if (!response.ok) {
      throw new Error(
        `Request "${method}" returned HTTP ${response.status}. ${redact(await response.text()).slice(0, 200)}`
      );
    }
    const message = parseRpcBody(await response.text()).find((item) => item.result || item.error);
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

  static async open(server: McpServer): Promise<McpSession> {
    const transport =
      server.transport === 'http'
        ? await HttpTransport.open(server)
        : await StdioTransport.open(server);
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

  async listTools(): Promise<McpToolDescriptor[]> {
    const result = await this.transport.request('tools/list', {});
    return normalizeTools(result)
      .filter((tool) => isToolAllowed(this.server, tool.name!))
      .map((tool) => ({
        serverId: this.server.id,
        serverLabel: this.server.label,
        name: tool.name!,
        title: tool.title,
        description: tool.description?.slice(0, 600),
        inputSchema: tool.inputSchema,
        readOnlyHint: mcpToolReadOnly(this.server, tool.name!, tool.annotations?.readOnlyHint)
      }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (!isToolAllowed(this.server, name)) {
      return {
        ok: false,
        content: `Tool "${name}" is not in the allow-list for ${this.server.label}.`
      };
    }
    try {
      const result = await this.transport.request('tools/call', { name, arguments: args });
      const text = flattenToolContent(result);
      return {
        ok: result.isError !== true,
        content: redact(text || '(the tool returned no content)').slice(0, MAX_TOOL_RESULT_CHARS)
      };
    } catch (error) {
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

/** Probe an MCP server: run the `initialize` + `tools/list` handshake and report results. */
export async function testMcpServer(server: McpServer): Promise<McpTestResult> {
  let session: McpSession;
  try {
    session = await McpSession.open(server);
  } catch (error) {
    return { ok: false, message: (error as Error).message };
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
      logs: session.logs || undefined
    };
  } catch (error) {
    return {
      ok: true,
      message: `Connected to ${session.serverName ?? 'server'}, but tools/list failed: ${(error as Error).message}`,
      serverName: session.serverName,
      logs: session.logs || undefined
    };
  } finally {
    session.close();
  }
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

  constructor(private readonly listServers: () => Promise<McpServer[]>) {}

  private static fingerprint(server: McpServer): string {
    return JSON.stringify([
      server.transport,
      server.url ?? '',
      server.command ?? '',
      server.args ?? [],
      server.env ?? {},
      server.tools ?? []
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

    const opening = McpSession.open(server)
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

  /** Every tool exposed by every enabled server. Unreachable servers are reported, not thrown. */
  async listTools(): Promise<{
    tools: McpToolDescriptor[];
    errors: Array<{ serverLabel: string; message: string }>;
  }> {
    const servers = (await this.listServers()).filter((server) => server.enabled);
    const tools: McpToolDescriptor[] = [];
    const errors: Array<{ serverLabel: string; message: string }> = [];
    for (const server of servers) {
      try {
        const session = await this.session(server);
        const discovered = await session.listTools();
        for (const tool of discovered) this.descriptors.set(`${tool.serverId}::${tool.name}`, tool);
        tools.push(...discovered);
      } catch (error) {
        this.release(server.id);
        errors.push({ serverLabel: server.label, message: (error as Error).message });
      }
    }
    return { tools, errors };
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<McpToolCallResult> {
    const server = (await this.listServers()).find((candidate) => candidate.id === serverId);
    if (!server) return { ok: false, content: `Unknown MCP server "${serverId}".` };
    if (!server.enabled) return { ok: false, content: `MCP server "${server.label}" is disabled.` };
    try {
      const session = await this.session(server);
      const result = await session.callTool(toolName, args);
      // A transport that died mid-call must not stay pooled for the whole idle window.
      if (!session.alive) this.releaseSession(server.id, session);
      return result;
    } catch (error) {
      this.release(server.id);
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
