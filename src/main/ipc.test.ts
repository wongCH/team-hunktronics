import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type {
  ApiTrace,
  AppSettings,
  ConnectionConfig,
  Conversation,
  LocalDataQuery,
  McpServer,
  McpTestResult,
  McpToolCatalog,
  SkillDefinition
} from '@shared/types';
import type { Store } from './store';
import type { Vault } from './vault';
import type { MemoryService } from './memoryService';
import type { LlmWikiService } from './llmWikiService';

/**
 * Backlog coverage: US-101/US-102 (connection CRUD + test), US-202 (write-only
 * secrets kept in sync), US-302 (cancel), US-501 (device-flow wiring), plus
 * FR-CHAT-04 Copilot gating and SEC-05/07 external-link handling.
 *
 * The Electron `ipcMain`, provider registry and device flow are mocked so we can
 * drive the registered handlers directly with in-memory Store/Vault doubles.
 */
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>()
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn) },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: class {}
}));
vi.mock('./providers', () => ({ getProvider: vi.fn() }));
vi.mock('./github/deviceFlow', () => ({ startDeviceFlow: vi.fn() }));

import { dialog, shell } from 'electron';
import { getProvider } from './providers';
import { startDeviceFlow } from './github/deviceFlow';
import { registerIpc } from './ipc';
import { IPC } from '@shared/ipc';

const getProviderMock = getProvider as unknown as ReturnType<typeof vi.fn>;
const startDeviceFlowMock = startDeviceFlow as unknown as ReturnType<typeof vi.fn>;
const openExternalMock = shell.openExternal as unknown as ReturnType<typeof vi.fn>;
const showOpenDialogMock = dialog.showOpenDialog as unknown as ReturnType<typeof vi.fn>;

class FakeStore {
  connections: ConnectionConfig[] = [];
  conversations: Conversation[] = [];
  traces: ApiTrace[] = [];
  skills: SkillDefinition[] = [];
  settings: AppSettings = {
    theme: 'linear-indigo',
    experimentalCopilot: false,
    activeConnectionId: null,
    activeModel: null,
    llmWikiPath: null,
    githubClientId: 'Iv1.default'
  };
  async listConnections() {
    return this.connections;
  }
  async getConnection(id: string) {
    return this.connections.find((c) => c.id === id);
  }
  async upsertConnection(conn: ConnectionConfig) {
    const i = this.connections.findIndex((c) => c.id === conn.id);
    if (i >= 0) this.connections[i] = conn;
    else this.connections.push(conn);
    return this.connections;
  }
  async removeConnection(id: string) {
    this.connections = this.connections.filter((c) => c.id !== id);
    return this.connections;
  }
  async listConversations() {
    return this.conversations;
  }
  async saveConversation(conv: Conversation) {
    this.conversations.unshift(conv);
    return this.conversations;
  }
  async deleteConversation(id: string) {
    this.conversations = this.conversations.filter((c) => c.id !== id);
    return this.conversations;
  }
  async listApiTraces() {
    return this.traces;
  }
  async saveApiTrace(trace: ApiTrace) {
    const i = this.traces.findIndex((t) => t.id === trace.id);
    if (i >= 0) this.traces[i] = trace;
    else this.traces.unshift(trace);
    return this.traces;
  }
  async clearApiTraces() {
    this.traces = [];
    return this.traces;
  }
  async listSkills() {
    return this.skills;
  }
  async saveSkill(skill: SkillDefinition) {
    this.skills = [skill, ...this.skills.filter((item) => item.id !== skill.id)];
    return this.skills;
  }
  async deleteSkill(id: string) {
    this.skills = this.skills.filter((skill) => skill.id !== id);
    return this.skills;
  }
  async queryLocalData(query: LocalDataQuery) {
    const rows = query.collection === 'connections' ? this.connections : [];
    return {
      collection: query.collection,
      rows,
      total: rows.length,
      matched: rows.length,
      returned: rows.length,
      truncated: false,
      source: 'json' as const
    };
  }
  async getSettings() {
    return this.settings;
  }
  async setSettings(patch: Partial<AppSettings>) {
    this.settings = { ...this.settings, ...patch };
    return this.settings;
  }

  mcpServers: McpServer[] = [];
  mcpCatalogs: McpToolCatalog[] = [];
  async listMcpServers() {
    return this.mcpServers;
  }
  async saveMcpServer(server: McpServer) {
    const i = this.mcpServers.findIndex((s) => s.id === server.id);
    if (i >= 0) this.mcpServers[i] = server;
    else this.mcpServers.push(server);
    return this.mcpServers;
  }
  async deleteMcpServer(id: string) {
    this.mcpCatalogs = this.mcpCatalogs.filter((c) => c.serverId !== id);
    this.mcpServers = this.mcpServers.filter((s) => s.id !== id);
    return this.mcpServers;
  }
  async listMcpToolCatalogs() {
    return this.mcpCatalogs;
  }
  async getMcpToolCatalog(serverId: string) {
    return this.mcpCatalogs.find((c) => c.serverId === serverId);
  }
  async saveMcpToolCatalog(catalog: McpToolCatalog) {
    this.mcpCatalogs = [
      ...this.mcpCatalogs.filter((c) => c.serverId !== catalog.serverId),
      catalog
    ];
    return this.mcpCatalogs;
  }
}

class FakeVault {
  secrets = new Map<string, string>();
  available = true;
  isAvailable() {
    return this.available;
  }
  backendName() {
    return this.available ? 'macOS Keychain' : 'unavailable';
  }
  async getSecret(id: string) {
    return this.secrets.get(id) ?? null;
  }
  async setSecret(id: string, secret: string) {
    this.secrets.set(id, secret);
  }
  async hasSecret(id: string) {
    return this.secrets.has(id);
  }
  async clearSecret(id: string) {
    this.secrets.delete(id);
  }
}

class FakeMemory {
  async list() {
    return [];
  }
  async write(command: unknown) {
    return command;
  }
  async search() {
    return [];
  }
  async health() {
    return { score: 100, totalBytes: 0, documentCount: 0, findings: [] };
  }
}

class FakeLlmWiki {
  async status(path: string | null) {
    return path
      ? { state: 'ready', path, pageCount: 4, message: 'ready' }
      : { state: 'found', path: '/wiki', pageCount: 4, message: 'found' };
  }
  async inspect(path: string) {
    return { state: 'ready', path, pageCount: 4, message: 'ready' };
  }
  async create(path: string) {
    return { state: 'ready', path: `${path}/LLM-Vault`, pageCount: 4, message: 'ready' };
  }
  async loadContext() {
    return '';
  }
}

let store: FakeStore;
let vault: FakeVault;
let send: ReturnType<typeof vi.fn>;

const invoke = (channel: string, ...args: unknown[]): unknown =>
  handlers.get(channel)!(null, ...args);

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function connection(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'c1',
    providerType: 'openai',
    label: 'My OpenAI',
    hasKey: false,
    createdAt: 1,
    updatedAt: 1,
    ...over
  };
}

beforeEach(() => {
  handlers.clear();
  store = new FakeStore();
  vault = new FakeVault();
  send = vi.fn();
  getProviderMock.mockReset();
  startDeviceFlowMock.mockReset();
  showOpenDialogMock.mockReset();
  registerIpc({
    getWindow: () => ({ webContents: { send } }) as never,
    store: store as unknown as Store,
    vault: vault as unknown as Vault,
    memory: new FakeMemory() as unknown as MemoryService,
    llmWiki: new FakeLlmWiki() as unknown as LlmWikiService
  });
});

describe('vault status', () => {
  it('reports availability and backend name', async () => {
    expect(await invoke(IPC.vaultStatus)).toEqual({ available: true, backend: 'macOS Keychain' });
  });
});

describe('connections (US-101)', () => {
  it('validates and creates a connection, seeding hasKey from the vault', async () => {
    vault.secrets.set('c1', 'sk-existing');
    const list = (await invoke(IPC.connectionsUpsert, connection())) as ConnectionConfig[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ label: 'My OpenAI', providerType: 'openai', hasKey: true });
  });

  it('rejects a connection without a label', async () => {
    await expect(invoke(IPC.connectionsUpsert, { providerType: 'openai' })).rejects.toThrow(
      /connection name is required/i
    );
  });

  it('rejects an invalid provider type', async () => {
    await expect(
      invoke(IPC.connectionsUpsert, { providerType: 'bogus', label: 'x' })
    ).rejects.toThrow(/invalid provider type/i);
  });

  it('clears the stored secret when a connection is removed', async () => {
    store.connections = [connection()];
    vault.secrets.set('c1', 'sk-x');
    await invoke(IPC.connectionsRemove, 'c1');
    expect(vault.secrets.has('c1')).toBe(false);
    expect(store.connections).toHaveLength(0);
  });

  it('clamps a context window override and drops unusable values (US-1302)', async () => {
    const upsert = async (contextWindow: unknown): Promise<ConnectionConfig> => {
      const list = (await invoke(IPC.connectionsUpsert, {
        ...connection(),
        contextWindow
      })) as ConnectionConfig[];
      return list[0];
    };

    expect((await upsert(65_536)).contextWindow).toBe(65_536);
    expect((await upsert('32768')).contextWindow).toBe(32_768);
    expect((await upsert(10)).contextWindow).toBe(2_048);
    expect((await upsert(9e9)).contextWindow).toBe(2_000_000);
    for (const invalid of [undefined, null, 0, -5, 'abc', {}]) {
      expect((await upsert(invalid)).contextWindow).toBeUndefined();
    }
  });
});

describe('local data explorer', () => {
  it('queries an allow-listed Store collection through IPC', async () => {
    store.connections = [connection()];

    const result = (await invoke(IPC.localDataQuery, {
      collection: 'connections',
      limit: 25
    })) as { rows: ConnectionConfig[]; source: string };

    expect(result.source).toBe('json');
    expect(result.rows).toEqual(store.connections);
  });
});

describe('skills library', () => {
  it('imports Markdown frontmatter and persists its instructions', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'acp-skill-'));
    const file = join(dir, 'review.md');
    await fs.writeFile(
      file,
      '---\nname: Evidence Review\ndescription: Check claims against evidence\n---\n\n# Instructions\n\nCite primary sources.'
    );
    showOpenDialogMock.mockResolvedValue({ canceled: false, filePaths: [file] });

    const skills = (await invoke(IPC.skillsImport)) as SkillDefinition[];
    expect(skills[0]).toMatchObject({
      id: 'evidence-review',
      name: 'Evidence Review',
      description: 'Check claims against evidence',
      sourceFile: 'review.md'
    });
    expect(skills[0].instructions).toContain('Cite primary sources.');
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('human llm-wiki', () => {
  it('references the discovered vault only after explicit confirmation', async () => {
    expect(store.settings.llmWikiPath).toBeNull();
    expect(await invoke(IPC.llmWikiStatus)).toMatchObject({ state: 'found', path: '/wiki' });

    expect(await invoke(IPC.llmWikiReferenceFound)).toMatchObject({
      state: 'ready',
      path: '/wiki'
    });
    expect(store.settings.llmWikiPath).toBe('/wiki');
  });
});

describe('connection test (US-102)', () => {
  it('reports success with the discovered model count', async () => {
    store.connections = [connection()];
    getProviderMock.mockReturnValue({ listModels: vi.fn(async () => [{ id: 'a' }, { id: 'b' }]) });
    const res = (await invoke(IPC.connectionsTest, 'c1')) as { ok: boolean; message: string };
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/2 model\(s\)/);
  });

  it('reports failure with the provider error message', async () => {
    store.connections = [connection()];
    getProviderMock.mockReturnValue({
      listModels: vi.fn(async () => {
        throw new Error('401 unauthorized');
      })
    });
    const res = (await invoke(IPC.connectionsTest, 'c1')) as { ok: boolean; message: string };
    expect(res).toMatchObject({ ok: false, message: '401 unauthorized' });
  });

  it('reports when the connection does not exist', async () => {
    expect(await invoke(IPC.connectionsTest, 'missing')).toMatchObject({ ok: false });
  });
});

describe('secrets stay write-only and in sync (US-202)', () => {
  it('stores a trimmed secret and flips hasKey to true', async () => {
    store.connections = [connection()];
    const res = await invoke(IPC.secretsSet, 'c1', '  sk-token  ');
    expect(res).toEqual({ ok: true });
    expect(vault.secrets.get('c1')).toBe('sk-token');
    expect((await store.getConnection('c1'))?.hasKey).toBe(true);
  });

  it('rejects an empty secret', async () => {
    await expect(invoke(IPC.secretsSet, 'c1', '   ')).rejects.toThrow(/cannot be empty/i);
  });

  it('clears a secret and flips hasKey to false', async () => {
    store.connections = [connection({ hasKey: true })];
    vault.secrets.set('c1', 'sk');
    await invoke(IPC.secretsClear, 'c1');
    expect(vault.secrets.has('c1')).toBe(false);
    expect((await store.getConnection('c1'))?.hasKey).toBe(false);
  });

  it('exposes only presence via secrets:has', async () => {
    vault.secrets.set('c1', 'sk');
    expect(await invoke(IPC.secretsHas, 'c1')).toBe(true);
    expect(await invoke(IPC.secretsHas, 'other')).toBe(false);
  });
});

describe('chat (US-302 / FR-CHAT-04)', () => {
  it('streams chunks then a done event and returns a stream id', async () => {
    store.connections = [connection()];
    getProviderMock.mockReturnValue({
      listModels: vi.fn(),
      streamChat: vi.fn(async (_ctx, _model, _msgs, _params, _signal, cb) => cb.onChunk('Hi'))
    });
    const res = (await invoke(IPC.chatSend, {
      connectionId: 'c1',
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }]
    })) as { streamId: string };
    expect(res.streamId).toEqual(expect.any(String));

    await tick();
    const channels = send.mock.calls.map((c) => c[0]);
    expect(channels).toContain(IPC.chatChunk);
    expect(channels).toContain(IPC.chatDone);
    const chunk = send.mock.calls.find((c) => c[0] === IPC.chatChunk)?.[1];
    expect(chunk).toMatchObject({ streamId: res.streamId, delta: 'Hi' });
    const updates = send.mock.calls.filter((c) => c[0] === IPC.traceUpdate);
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const lastTrace = updates[updates.length - 1][1].trace as ApiTrace;
    expect(lastTrace.status).toBe('done');
    expect(lastTrace.response.preview).toBe('Hi');
  });

  it('keeps only a bounded response preview and no raw prompt content', async () => {
    store.connections = [connection()];
    const long = 'x'.repeat(2500);
    getProviderMock.mockReturnValue({
      listModels: vi.fn(),
      streamChat: vi.fn(async (_ctx, _model, _msgs, _params, _signal, cb) => cb.onChunk(long))
    });
    await invoke(IPC.chatSend, {
      connectionId: 'c1',
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      traceContext: { source: 'agent', agentId: 'a1', agentName: 'Worker' }
    });
    await tick();
    const latest = store.traces[0];
    expect(latest.response.preview.length).toBe(2000);
    expect(latest.response.characterCount).toBe(2500);
    expect(latest.response.truncated).toBe(true);
    expect(latest.request).not.toHaveProperty('messages');
    expect(latest.context).toMatchObject({ source: 'agent', agentId: 'a1', agentName: 'Worker' });
  });

  it('rejects when no model is selected', async () => {
    store.connections = [connection()];
    await expect(
      invoke(IPC.chatSend, { connectionId: 'c1', model: '', messages: [] })
    ).rejects.toThrow(/no model selected/i);
  });

  it('gates the experimental Copilot provider behind the setting (FR-CHAT-04)', async () => {
    store.connections = [connection({ providerType: 'copilot' })];
    store.settings.experimentalCopilot = false;
    await expect(
      invoke(IPC.chatSend, { connectionId: 'c1', model: 'gpt-4o', messages: [] })
    ).rejects.toThrow(/experimental Copilot/i);
  });

  it('acknowledges a cancel request', async () => {
    expect(await invoke(IPC.chatCancel, 'any-id')).toEqual({ ok: true });
  });
});

describe('api traces', () => {
  it('lists and clears traces', async () => {
    store.traces = [
      {
        id: 't1',
        streamId: 's1',
        providerType: 'openai',
        connectionId: 'c1',
        model: 'gpt-4o',
        request: { messageCount: 0, characterCount: 0, hasSystemContext: false, startedAt: 1 },
        response: {
          preview: 'ok',
          characterCount: 2,
          truncated: false,
          chunks: 1,
          doneAt: 2,
          error: null,
          cancelled: false
        },
        context: { source: 'chat', agentId: null, agentName: null },
        status: 'done',
        createdAt: 1,
        updatedAt: 2
      }
    ];
    expect(await invoke(IPC.tracesList)).toHaveLength(1);
    await invoke(IPC.tracesClear);
    expect(await invoke(IPC.tracesList)).toHaveLength(0);
  });
});

describe('github device flow (US-501 wiring)', () => {
  it('stores the returned token as the connection secret', async () => {
    store.connections = [connection({ providerType: 'github-models' })];
    startDeviceFlowMock.mockReturnValue({ promise: Promise.resolve('gho_tok'), cancel: vi.fn() });

    const res = await invoke(IPC.githubStartDeviceFlow, 'c1', 'read:user');
    expect(res).toMatchObject({ ok: true, stored: true });
    expect(vault.secrets.get('c1')).toBe('gho_tok');
    expect((await store.getConnection('c1'))?.hasKey).toBe(true);
    expect(startDeviceFlowMock).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'Iv1.default', scope: 'read:user' })
    );
  });

  it('fails gracefully for an unknown connection', async () => {
    expect(await invoke(IPC.githubStartDeviceFlow, 'missing')).toMatchObject({
      ok: false,
      stored: false
    });
  });
});

describe('external links (SEC-05 / SEC-07)', () => {
  it('opens http(s) urls in the OS browser', async () => {
    await invoke(IPC.openExternal, 'https://example.com');
    expect(openExternalMock).toHaveBeenCalledWith('https://example.com');
  });

  it('refuses non-http schemes', async () => {
    const res = await invoke(IPC.openExternal, 'file:///etc/passwd');
    expect(res).toEqual({ ok: true });
    expect(openExternalMock).not.toHaveBeenCalled();
  });
});

/**
 * MCP server configuration (US-1401) and discovery persistence (US-1402). Every handler
 * validates its own payload, and no credential value is ever written to the server record.
 */
describe('MCP servers (US-1401 / US-1402)', () => {
  const mcpServer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'm1',
    label: 'Microsoft Learn',
    transport: 'http',
    url: 'https://learn.microsoft.com/api/mcp',
    tools: ['*'],
    enabled: true,
    ...over
  });

  const save = (over: Record<string, unknown> = {}): Promise<McpServer[]> =>
    invoke(IPC.mcpServersSave, mcpServer(over)) as Promise<McpServer[]>;

  describe('payload validation', () => {
    it.each([
      ['a non-object payload', 'nope', /invalid mcp server payload/i],
      ['a missing name', { transport: 'http', url: 'https://x.test' }, /name is required/i],
      ['a non-http url', mcpServer({ url: 'file:///etc/passwd' }), /valid http\(s\) url/i],
      [
        'a stdio server with no command',
        mcpServer({ transport: 'stdio', command: '' }),
        /launch command is required/i
      ],
      [
        'a header name with a newline',
        mcpServer({ env: { 'X-Bad\nInjected': 'v' } }),
        /invalid characters/i
      ],
      [
        'a header value with a newline',
        mcpServer({ env: { 'X-Ok': 'v\r\nX-Evil: 1' } }),
        /invalid characters/i
      ],
      [
        'a header name that is not a token',
        mcpServer({ env: { 'bad header': 'v' } }),
        /not a valid http header name/i
      ],
      [
        'a bogus auth type',
        mcpServer({ auth: { type: 'oauth2' } }),
        /invalid mcp authentication type/i
      ],
      [
        'env auth on an http server',
        mcpServer({ auth: { type: 'env', name: 'K' } }),
        /stdio servers only/i
      ],
      [
        'bearer auth on a stdio server',
        mcpServer({ transport: 'stdio', command: 'npx', auth: { type: 'bearer' } }),
        /environment variable/i
      ],
      [
        'an unusable header name for auth',
        mcpServer({ auth: { type: 'header', name: 'bad name' } }),
        /invalid authentication header name/i
      ]
    ])('rejects %s', async (_label, payload, message) => {
      await expect(invoke(IPC.mcpServersSave, payload)).rejects.toThrow(message as RegExp);
    });

    it.each([IPC.mcpServersDelete, IPC.mcpServersClearSecret, IPC.mcpServersCatalog])(
      'rejects a malformed id on %s',
      async (channel) => {
        await expect(invoke(channel, { id: 'm1' })).rejects.toThrow(/invalid mcp server id/i);
      }
    );

    it('rejects an empty or oversized secret', async () => {
      await expect(invoke(IPC.mcpServersSetSecret, 'm1', '   ')).rejects.toThrow(
        /cannot be empty/i
      );
      await expect(invoke(IPC.mcpServersSetSecret, 'm1', 'x'.repeat(8_001))).rejects.toThrow(
        /too long/i
      );
    });
  });

  it('defaults trustAnnotations off and only accepts an explicit opt-in', async () => {
    expect((await save())[0].trustAnnotations).toBe(false);
    expect((await save({ trustAnnotations: 'yes' }))[0].trustAnnotations).toBe(false);
    expect((await save({ trustAnnotations: true }))[0].trustAnnotations).toBe(true);
  });

  it('never lets the renderer assert that a credential exists', async () => {
    const [server] = await save({ auth: { type: 'bearer', hasSecret: true } });
    // The vault is empty, so the persisted record must say so regardless of the payload.
    expect(server.auth).toEqual({ type: 'bearer', hasSecret: false });
  });

  it('stores a credential in the vault under a namespaced key and mirrors the flag', async () => {
    await save({ auth: { type: 'bearer' } });

    const withSecret = (await invoke(IPC.mcpServersSetSecret, 'm1', ' tok-123 ')) as McpServer[];

    expect(vault.secrets.get('mcp:m1')).toBe('tok-123');
    // Namespaced so an MCP server id can never read back a connection's API key.
    expect(vault.secrets.has('m1')).toBe(false);
    expect(withSecret[0].auth).toEqual({ type: 'bearer', hasSecret: true });
    expect(JSON.stringify(store.mcpServers)).not.toContain('tok-123');

    const cleared = (await invoke(IPC.mcpServersClearSecret, 'm1')) as McpServer[];
    expect(vault.secrets.has('mcp:m1')).toBe(false);
    expect(cleared[0].auth).toEqual({ type: 'bearer', hasSecret: false });
  });

  it('moves a legacy plaintext header credential into the vault on the next save', async () => {
    const [server] = await save({ env: { Authorization: 'Bearer legacy-token', 'X-R': 'westus' } });

    expect(vault.secrets.get('mcp:m1')).toBe('legacy-token');
    expect(server.auth).toEqual({ type: 'bearer', hasSecret: true });
    expect(server.env).toEqual({ 'X-R': 'westus' });
    expect(JSON.stringify(store.mcpServers)).not.toContain('legacy-token');
  });

  it('clears the stored credential when the server is deleted', async () => {
    await save({ auth: { type: 'bearer' } });
    await invoke(IPC.mcpServersSetSecret, 'm1', 'tok-123');

    await invoke(IPC.mcpServersDelete, 'm1');

    expect(vault.secrets.has('mcp:m1')).toBe(false);
    expect(store.mcpServers).toHaveLength(0);
  });

  it('sends the vault credential on test and persists the discovered catalog', async () => {
    const headers: Headers[] = [];
    const frame = (payload: unknown): Response =>
      new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        headers.push(new Headers(init.headers as HeadersInit));
        const body = String(init.body ?? '');
        if (body.includes('"initialize"')) {
          return frame({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Learn' } }
          });
        }
        if (body.includes('notifications/initialized')) return new Response(null, { status: 202 });
        return frame({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: [{ name: 'search', description: 'Find docs' }] }
        });
      })
    );
    await save({ auth: { type: 'bearer' } });
    await invoke(IPC.mcpServersSetSecret, 'm1', 'tok-123');

    const result = (await invoke(
      IPC.mcpServersTest,
      mcpServer({ auth: { type: 'bearer' } })
    )) as McpTestResult;

    expect(result.ok).toBe(true);
    expect(headers[0].get('authorization')).toBe('Bearer tok-123');
    expect(JSON.stringify(result)).not.toContain('tok-123');
    // The snapshot survives a restart, carries the schema text, and records its own expiry.
    const [catalog] = store.mcpCatalogs;
    expect(catalog.serverId).toBe('m1');
    expect(catalog.tools[0]).toMatchObject({ name: 'search', description: 'Find docs' });
    expect(catalog.expiresAt).toBeGreaterThan(catalog.discoveredAt);
    vi.unstubAllGlobals();
  });

  it('withholds an expired snapshot instead of presenting it as current', async () => {
    const now = Date.now();
    store.mcpCatalogs = [
      {
        serverId: 'm1',
        serverLabel: 'Fresh',
        discoveredAt: now,
        expiresAt: now + 60_000,
        tools: []
      },
      { serverId: 'm2', serverLabel: 'Stale', discoveredAt: 0, expiresAt: now - 1, tools: [] }
    ];

    const all = (await invoke(IPC.mcpServersCatalog)) as McpToolCatalog[];
    expect(all.map((entry) => entry.serverId)).toEqual(['m1']);

    expect(await invoke(IPC.mcpServersCatalog, 'm1')).toHaveLength(1);
    expect(await invoke(IPC.mcpServersCatalog, 'm2')).toEqual([]);
  });
});
