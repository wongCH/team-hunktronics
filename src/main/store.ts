import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { basename, dirname, join, relative, resolve, sep } from 'path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Approval,
  AgentPipeline,
  AgentSchedule,
  AgentTask,
  AgentConfig,
  ApiTrace,
  AppSettings,
  ConnectionConfig,
  Conversation,
  ConversationCheckpoint,
  ConversationSearchHit,
  ConversationSearchMatch,
  DurableContextItem,
  McpServer,
  McpToolCatalog,
  PipelineExecution,
  Project,
  PromptPreset,
  ProvenanceRef,
  RunArtifact,
  RunContextSnapshot,
  RunView,
  SkillDefinition,
  Swimlane,
  TaskStatus,
  ToolAction,
  ToolEvidence,
  LocalDataCollection,
  LocalDataQuery,
  LocalDataResult
} from '@shared/types';
import { DEFAULT_APP_THEME, DEFAULT_GITHUB_CLIENT_ID, isAppTheme } from '@shared/types';
import { SPEECH_RATE, clampSpeechRate } from '@shared/voice';
import { normalizeTeam, validateTeam } from './teamGraph';
import { openDatabase, transaction } from './db';
import {
  findMatches,
  globPattern,
  normalizeQuery,
  parseSearchTerms,
  redactionHidMatch,
  toSearchMatch
} from './conversationSearch';
import { redact } from './mcpService';
import { MAX_CHECKPOINTS_PER_CONVERSATION, type CheckpointMessage } from './checkpointSummary';
import {
  MAX_DURABLE_ITEMS_PER_CONVERSATION,
  normalizeDurableItem,
  supersede
} from './durableContext';

type PersistedAgent = Omit<AgentConfig, 'soul'> & { soul?: string };

const SAFE_AGENT_ID = /^[a-zA-Z0-9_-]{1,200}$/;
const MAX_CAPABILITY_CHARS = 500;
/** Marks the one-time pre-SQLite conversations.json import as applied. */
const CONVERSATIONS_IMPORT_KEY = 'import:conversations.json';
/** Marks the one-time pre-SQLite tasks.json import as applied. */
const TASKS_IMPORT_KEY = 'import:tasks.json';
/** Excerpts returned per conversation by search; the full count is reported separately. */
const MAX_MATCHES_PER_CONVERSATION = 3;
/** Hard ceiling on retained tool evidence records, independent of their expiry. */
export const MAX_TOOL_EVIDENCE_RECORDS = 500;

function soulPathFor(agentId: string): string {
  return `agents/${agentId}/SOUL.md`;
}

function capabilityManifest(agent: AgentConfig): string {
  const identity = agent.soul.trim() || agent.capabilities?.trim() || '';
  return [agent.name, agent.title, agent.skills.join(' '), identity]
    .filter(Boolean)
    .join(' · ')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_CAPABILITY_CHARS);
}

function toAgentShell(agent: PersistedAgent): AgentConfig {
  return {
    ...agent,
    soul: '',
    soulPath: soulPathFor(agent.id),
    capabilities:
      agent.capabilities?.trim().slice(0, MAX_CAPABILITY_CHARS) ??
      capabilityManifest({ ...agent, soul: agent.soul ?? '' })
  };
}

function toPersistedAgent(agent: AgentConfig): PersistedAgent {
  const { soul: _soul, ...metadata } = agent;
  return {
    ...metadata,
    soulPath: soulPathFor(agent.id),
    capabilities: agent.soul.trim()
      ? capabilityManifest(agent)
      : (agent.capabilities?.trim().slice(0, MAX_CAPABILITY_CHARS) ?? capabilityManifest(agent))
  };
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(file, 'utf-8');
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    try {
      const backup = await fs.readFile(`${file}.bak`, 'utf-8');
      return JSON.parse(backup) as T;
    } catch {
      throw new Error(`Stored data is corrupt and no valid backup is available: ${basename(file)}`);
    }
  }
}

const writeQueues = new Map<string, Promise<void>>();

async function atomicWriteText(file: string, content: string): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const handle = await fs.open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Copies a legacy JSON file to its pre-migration backups *before* any row is written (US-1201).
 *
 * Two copies are kept: a timestamped snapshot, so a retried migration can never overwrite the
 * evidence left by an earlier attempt, and a stable `.pre-sqlite.bak` alias that is easy to
 * find by hand. The source file itself is never modified, truncated, or deleted.
 */
async function writePreMigrationBackup(file: string, raw: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await atomicWriteText(`${file}.pre-sqlite.${stamp}.bak`, raw);
  await atomicWriteText(`${file}.pre-sqlite.bak`, raw);
}

async function writeJsonNow(file: string, data: unknown): Promise<void> {
  try {
    const current = await fs.readFile(file, 'utf8');
    JSON.parse(current);
    await atomicWriteText(`${file}.bak`, current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  await atomicWriteText(file, JSON.stringify(data, null, 2));
}

async function writeJson(file: string, data: unknown): Promise<void> {
  const previous = writeQueues.get(file) ?? Promise.resolve();
  const current = previous.then(() => writeJsonNow(file, data));
  writeQueues.set(file, current);
  try {
    await current;
  } finally {
    if (writeQueues.get(file) === current) writeQueues.delete(file);
  }
}

async function updateJson<T>(file: string, fallback: T, update: (current: T) => T): Promise<T> {
  const previous = writeQueues.get(file) ?? Promise.resolve();
  let result!: T;
  const current = previous.then(async () => {
    result = update(await readJson(file, fallback));
    await writeJsonNow(file, result);
  });
  writeQueues.set(file, current);
  try {
    await current;
    return result;
  } finally {
    if (writeQueues.get(file) === current) writeQueues.delete(file);
  }
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: DEFAULT_APP_THEME,
  experimentalCopilot: false,
  activeConnectionId: null,
  activeModel: null,
  llmWikiPath: null,
  githubClientId: DEFAULT_GITHUB_CLIENT_ID,
  // Updates are a remote code-delivery path, so the check is opt-in (US-1002).
  autoUpdateEnabled: false,
  // Voice is opt-in in both directions (US-1501/US-1502): nothing is spoken aloud and no
  // microphone is opened until the user turns it on, and audio never leaves the machine
  // unless a second, separate consent allows it.
  speakRepliesEnabled: false,
  speechVoiceUri: null,
  speechRate: SPEECH_RATE.default,
  speechLang: null,
  // The platform synthesiser keeps the reply text in this process; a synthesis server is
  // opt-in and, even then, only ever one on this machine.
  speechEngine: 'system',
  speechConnectionId: null,
  speechModel: null,
  voiceInputEnabled: false,
  voiceConnectionId: null,
  voiceModel: null,
  voiceRemoteAudioAllowed: false,
  // Acting while nobody is watching is its own consent (US-1603): closing the window quits
  // the app until the user says otherwise.
  backgroundSchedulesEnabled: false,
  // Never onboarded, so the first launch opens the setup wizard exactly once.
  onboardingCompletedAt: null
};

/** Plaintext (non-secret) persistence for connections, conversations, and settings. */
export class Store {
  private readonly root: string;
  private readonly connectionsFile: string;
  private readonly conversationsFile: string;
  private readonly mcpServersFile: string;
  private readonly mcpToolCatalogsFile: string;
  private readonly agentsFile: string;
  private readonly tasksFile: string;
  private readonly schedulesFile: string;
  private readonly pipelinesFile: string;
  private readonly pipelineExecutionsFile: string;
  private readonly artifactsFile: string;
  private readonly toolActionsFile: string;
  private readonly toolEvidenceFile: string;
  private readonly approvalsFile: string;
  private readonly skillsFile: string;
  private readonly tracesFile: string;
  private readonly settingsFile: string;
  private readonly db: DatabaseSync;
  private conversationImport: Promise<void> | null = null;
  private taskImport: Promise<void> | null = null;
  private agentMutationQueue: Promise<void> = Promise.resolve();
  private agentMigration: Promise<void> | null = null;
  private agentsCache: AgentConfig[] | null = null;

  constructor(dir: string) {
    this.root = resolve(dir);
    this.connectionsFile = join(dir, 'connections.json');
    this.conversationsFile = join(dir, 'conversations.json');
    this.mcpServersFile = join(dir, 'mcp-servers.json');
    this.mcpToolCatalogsFile = join(dir, 'mcp-tool-catalogs.json');
    this.agentsFile = join(dir, 'agents.json');
    this.tasksFile = join(dir, 'tasks.json');
    this.schedulesFile = join(dir, 'schedules.json');
    this.pipelinesFile = join(dir, 'pipelines.json');
    this.pipelineExecutionsFile = join(dir, 'pipeline-executions.json');
    this.artifactsFile = join(dir, 'artifacts.json');
    this.toolActionsFile = join(dir, 'tool-actions.json');
    this.toolEvidenceFile = join(dir, 'tool-evidence.json');
    this.approvalsFile = join(dir, 'approvals.json');
    this.skillsFile = join(dir, 'skills.json');
    this.tracesFile = join(dir, 'traces.json');
    this.settingsFile = join(dir, 'settings.json');
    this.db = openDatabase(this.root);
  }

  /** Releases the SQLite handle. Used by tests and on application shutdown. */
  close(): void {
    this.db.close();
  }

  listConnections(): Promise<ConnectionConfig[]> {
    return readJson<ConnectionConfig[]>(this.connectionsFile, []);
  }

  async getConnection(id: string): Promise<ConnectionConfig | undefined> {
    return (await this.listConnections()).find((c) => c.id === id);
  }

  async upsertConnection(conn: ConnectionConfig): Promise<ConnectionConfig[]> {
    const list = await this.listConnections();
    const idx = list.findIndex((c) => c.id === conn.id);
    if (idx >= 0) list[idx] = conn;
    else list.push(conn);
    await writeJson(this.connectionsFile, list);
    return list;
  }

  async removeConnection(id: string): Promise<ConnectionConfig[]> {
    const list = (await this.listConnections()).filter((c) => c.id !== id);
    await writeJson(this.connectionsFile, list);
    // Presets are scoped to a connection and cannot outlive it. `prompt_presets` has no
    // foreign key to fall back on (connections live in JSON), so the cascade is explicit;
    // `conversations.preset_id` is nulled by the ON DELETE SET NULL on that column.
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM prompt_presets WHERE connection_id = ?').run(id);
    });
    return list;
  }

  // ---- Prompt presets (US-601) ----

  private readPresets(connectionId?: string): PromptPreset[] {
    const rows = (
      connectionId
        ? this.db
            .prepare('SELECT * FROM prompt_presets WHERE connection_id = ? ORDER BY created_at, id')
            .all(connectionId)
        : this.db.prepare('SELECT * FROM prompt_presets ORDER BY created_at, id').all()
    ) as Array<Record<string, string | number | null>>;
    return rows.map((row) => {
      const preset: PromptPreset = {
        id: String(row.id),
        connectionId: String(row.connection_id),
        name: String(row.name ?? ''),
        systemPrompt: String(row.system_prompt ?? ''),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at)
      };
      if (row.temperature !== null) preset.temperature = Number(row.temperature);
      if (row.top_p !== null) preset.topP = Number(row.top_p);
      if (row.max_tokens !== null) preset.maxTokens = Number(row.max_tokens);
      if (row.frequency_penalty !== null) preset.frequencyPenalty = Number(row.frequency_penalty);
      if (row.presence_penalty !== null) preset.presencePenalty = Number(row.presence_penalty);
      return preset;
    });
  }

  async listPromptPresets(connectionId?: string): Promise<PromptPreset[]> {
    return this.readPresets(connectionId);
  }

  async getPromptPreset(id: string): Promise<PromptPreset | undefined> {
    if (!id) return undefined;
    return this.readPresets().find((preset) => preset.id === id);
  }

  /** Upserts a preset. The caller is responsible for validating and clamping it first. */
  async savePromptPreset(preset: PromptPreset): Promise<PromptPreset[]> {
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO prompt_presets
             (id, connection_id, name, system_prompt, temperature, top_p, max_tokens,
              frequency_penalty, presence_penalty, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             connection_id = excluded.connection_id,
             name = excluded.name,
             system_prompt = excluded.system_prompt,
             temperature = excluded.temperature,
             top_p = excluded.top_p,
             max_tokens = excluded.max_tokens,
             frequency_penalty = excluded.frequency_penalty,
             presence_penalty = excluded.presence_penalty,
             updated_at = excluded.updated_at`
        )
        .run(
          preset.id,
          preset.connectionId,
          preset.name,
          preset.systemPrompt ?? '',
          preset.temperature ?? null,
          preset.topP ?? null,
          preset.maxTokens ?? null,
          preset.frequencyPenalty ?? null,
          preset.presencePenalty ?? null,
          Number(preset.createdAt) || Date.now(),
          Number(preset.updatedAt) || Date.now()
        );
    });
    return this.readPresets(preset.connectionId);
  }

  async deletePromptPreset(id: string): Promise<PromptPreset[]> {
    const connectionId = (await this.getPromptPreset(id))?.connectionId;
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM prompt_presets WHERE id = ?').run(id);
    });
    return this.readPresets(connectionId);
  }

  listMcpServers(): Promise<McpServer[]> {
    return readJson<McpServer[]>(this.mcpServersFile, []);
  }

  async saveMcpServer(server: McpServer): Promise<McpServer[]> {
    return updateJson<McpServer[]>(this.mcpServersFile, [], (current) => {
      const list = [...current];
      const idx = list.findIndex((s) => s.id === server.id);
      if (idx >= 0) list[idx] = server;
      else list.push(server);
      return list;
    });
  }

  async deleteMcpServer(id: string): Promise<McpServer[]> {
    await updateJson<McpToolCatalog[]>(this.mcpToolCatalogsFile, [], (current) =>
      current.filter((entry) => entry.serverId !== id)
    );
    return updateJson<McpServer[]>(this.mcpServersFile, [], (current) =>
      current.filter((s) => s.id !== id)
    );
  }

  /**
   * Discovered tool catalogs (US-1402). Persisted so descriptions and input schemas survive
   * a restart; each entry carries its own `expiresAt` so a stale snapshot is visibly stale
   * rather than silently trusted.
   */
  listMcpToolCatalogs(): Promise<McpToolCatalog[]> {
    return readJson<McpToolCatalog[]>(this.mcpToolCatalogsFile, []);
  }

  async getMcpToolCatalog(serverId: string): Promise<McpToolCatalog | undefined> {
    return (await this.listMcpToolCatalogs()).find((entry) => entry.serverId === serverId);
  }

  async saveMcpToolCatalog(catalog: McpToolCatalog): Promise<McpToolCatalog[]> {
    return updateJson<McpToolCatalog[]>(this.mcpToolCatalogsFile, [], (current) => {
      const list = current.filter((entry) => entry.serverId !== catalog.serverId);
      list.push(catalog);
      return list;
    });
  }

  // ---- Conversations, messages, and runs (SQLite; US-1201 / US-1202) ----

  /**
   * Imports a pre-SQLite `conversations.json` exactly once (US-1201).
   *
   * Safety contract, in order:
   * 1. The source file is copied to `conversations.json.pre-sqlite.bak` *before* any row is
   *    written, and the original `conversations.json` is never modified or deleted.
   * 2. All rows are written inside one transaction.
   * 3. Row counts are verified against the source *inside* that transaction. Any mismatch
   *    throws, so the transaction rolls back and the `meta` marker is never written — the
   *    database is left exactly as it was and the JSON remains authoritative.
   * 4. The `meta` marker makes a successful import idempotent: a later start never
   *    re-imports or duplicates, even though the source file is still on disk.
   *
   * The migration is therefore reversible: delete `app.db` (and its `-wal`/`-shm` peers) and
   * the untouched `conversations.json` is imported again from scratch.
   */
  private importLegacyConversations(): Promise<void> {
    if (!this.conversationImport) {
      this.conversationImport = this.runConversationImport().catch((error: unknown) => {
        this.conversationImport = null;
        throw error;
      });
    }
    return this.conversationImport;
  }

  private async runConversationImport(): Promise<void> {
    const done = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(CONVERSATIONS_IMPORT_KEY);
    if (done) return;

    let raw: string | null = null;
    try {
      raw = await fs.readFile(this.conversationsFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    let legacy: Conversation[] = [];
    if (raw !== null) {
      try {
        legacy = JSON.parse(raw) as Conversation[];
      } catch {
        // Malformed primary: recover from the write-time backup, as readJson() does.
        const backup = await fs.readFile(`${this.conversationsFile}.bak`, 'utf8').catch(() => {
          throw new Error(
            'Stored data is corrupt and no valid backup is available: conversations.json'
          );
        });
        legacy = JSON.parse(backup) as Conversation[];
      }
      if (!Array.isArray(legacy)) legacy = [];
      await writePreMigrationBackup(this.conversationsFile, raw);
    }

    const valid = legacy.filter(
      (conversation): conversation is Conversation =>
        Boolean(conversation) && typeof conversation?.id === 'string' && conversation.id.length > 0
    );

    transaction(this.db, () => {
      const baseline = {
        conversations: this.countRows('conversations'),
        messages: this.countRows('messages')
      };
      valid.forEach((conversation, index) => {
        this.writeConversation(conversation, index);
      });
      // Verified inside the transaction: a mismatch rolls the whole import back.
      this.verifyConversationImport(valid, baseline);
      this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        CONVERSATIONS_IMPORT_KEY,
        JSON.stringify({
          at: Date.now(),
          conversations: valid.length,
          messages: valid.reduce(
            (total, conversation) =>
              total + (Array.isArray(conversation.messages) ? conversation.messages.length : 0),
            0
          ),
          skipped: legacy.length - valid.length
        })
      );
    });
  }

  /** Total rows in a fixed, non-user-supplied table name. Used for migration verification. */
  private countRows(table: 'conversations' | 'messages' | 'tasks'): number {
    const [row] = this.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).all() as [
      { total: number }
    ];
    return Number(row?.total ?? 0);
  }

  /**
   * Post-migration verification for {@link importLegacyConversations}. Row counts are compared
   * as a delta against the pre-import baseline (so a partially populated database is detected
   * rather than silently absorbed), and every conversation's key fields plus its full ordered
   * message list are compared against the source entry.
   *
   * Throwing here aborts the enclosing transaction, which is the fail-closed path: no rows,
   * no marker, original JSON intact, import retried on the next call.
   */
  private verifyConversationImport(
    expected: Conversation[],
    baseline: { conversations: number; messages: number }
  ): void {
    const ids = expected.map((conversation) => conversation.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error(
        'conversations.json contains duplicate conversation ids; nothing was imported and the file is unchanged.'
      );
    }

    const addedConversations = this.countRows('conversations') - baseline.conversations;
    if (addedConversations !== expected.length) {
      throw new Error(
        `Migration verification failed: expected ${expected.length} new conversation row(s), found ${addedConversations}; nothing was imported.`
      );
    }

    const header = this.db.prepare('SELECT title, created_at FROM conversations WHERE id = ?');
    const bodies = this.db.prepare(
      'SELECT seq, role, content FROM messages WHERE conversation_id = ? ORDER BY seq'
    );
    let expectedMessages = 0;

    for (const conversation of expected) {
      const stored = header.get(conversation.id) as
        { title: string; created_at: number } | undefined;
      if (!stored) {
        throw new Error(
          `Migration verification failed: conversation ${conversation.id} was not written; nothing was imported.`
        );
      }
      // Key fields, compared against the same normalisation writeConversation() applies. A
      // missing/zero source timestamp is stamped with now(), so only real values are checked.
      const createdAt = Number(conversation.createdAt) || 0;
      if (
        String(stored.title) !== (conversation.title ?? '') ||
        (createdAt > 0 && Number(stored.created_at) !== createdAt)
      ) {
        throw new Error(
          `Migration verification failed: conversation ${conversation.id} was stored with different key fields; nothing was imported.`
        );
      }

      const wanted = Array.isArray(conversation.messages) ? conversation.messages : [];
      const got = bodies.all(conversation.id) as Array<{
        seq: number;
        role: string;
        content: string;
      }>;
      if (got.length !== wanted.length) {
        throw new Error(
          `Migration verification failed: conversation ${conversation.id} imported ${got.length} of ${wanted.length} message(s); nothing was imported.`
        );
      }
      wanted.forEach((message, seq) => {
        const row = got[seq];
        if (
          Number(row.seq) !== seq ||
          row.role !== message.role ||
          String(row.content) !== (message.content ?? '')
        ) {
          throw new Error(
            `Migration verification failed: message ${seq} of conversation ${conversation.id} does not match the source file; nothing was imported.`
          );
        }
      });
      expectedMessages += wanted.length;
    }

    const addedMessages = this.countRows('messages') - baseline.messages;
    if (addedMessages !== expectedMessages) {
      throw new Error(
        `Migration verification failed: expected ${expectedMessages} new message row(s), found ${addedMessages}; nothing was imported.`
      );
    }
  }

  /** Upserts a conversation and reconciles its messages, keeping existing message ids. */
  private writeConversation(conversation: Conversation, sortOrder?: number): void {
    const existing = this.db
      .prepare('SELECT sort_order FROM conversations WHERE id = ?')
      .get(conversation.id) as { sort_order: number } | undefined;
    const order = sortOrder ?? existing?.sort_order ?? this.nextSortOrder();
    const createdAt = Number(conversation.createdAt) || Date.now();
    const updatedAt = Number(conversation.updatedAt) || createdAt;

    this.db
      .prepare(
        `INSERT INTO conversations
           (id, title, thread_type, agent_id, connection_id, model, preset_id, created_at, updated_at, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           title = excluded.title,
           thread_type = excluded.thread_type,
           agent_id = excluded.agent_id,
           connection_id = excluded.connection_id,
           model = excluded.model,
           preset_id = excluded.preset_id,
           updated_at = excluded.updated_at`
      )
      .run(
        conversation.id,
        conversation.title ?? '',
        conversation.threadType ?? null,
        conversation.agentId ?? null,
        conversation.connectionId ?? null,
        conversation.model ?? null,
        // A preset that no longer exists is unfiled rather than raising a foreign-key error
        // that would make the conversation unsaveable.
        this.knownPresetId(conversation.presetId),
        createdAt,
        updatedAt,
        order
      );

    const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
    const stored = this.db
      .prepare('SELECT id, seq, role, content FROM messages WHERE conversation_id = ? ORDER BY seq')
      .all(conversation.id) as Array<{ id: string; seq: number; role: string; content: string }>;
    const bySeq = new Map(stored.map((row) => [row.seq, row]));
    // Only the trailing row is a live streaming draft; everything before it is finalized.
    const draftSeq = stored.length - 1;
    const upsert = this.db.prepare(
      `INSERT INTO messages (id, conversation_id, seq, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (conversation_id, seq) DO UPDATE SET
         role = excluded.role,
         content = excluded.content`
    );
    const now = Date.now();
    messages.forEach((message, seq) => {
      const existing = bySeq.get(seq);
      const content = message.content ?? '';
      // Messages are immutable (US-1202): a finalized turn may be truncated away, never
      // rewritten in place. Rejecting here keeps stored history a faithful record.
      if (
        existing &&
        seq < draftSeq &&
        (existing.role !== message.role || existing.content !== content)
      ) {
        throw new Error(
          `Message ${seq} of conversation ${conversation.id} is already finalized and cannot be rewritten.`
        );
      }
      upsert.run(existing?.id ?? randomUUID(), conversation.id, seq, message.role, content, now);
    });
    if (stored.length > messages.length) {
      this.db
        .prepare('DELETE FROM messages WHERE conversation_id = ? AND seq >= ?')
        .run(conversation.id, messages.length);
    }
  }

  /** Returns the preset id only when the row still exists, otherwise `null` (unfiled). */
  private knownPresetId(presetId: string | null | undefined): string | null {
    if (!presetId) return null;
    const rows = this.db.prepare('SELECT id FROM prompt_presets WHERE id = ?').all(presetId);
    return rows.length ? presetId : null;
  }

  private nextSortOrder(): number {
    const [row] = this.db.prepare('SELECT MIN(sort_order) AS lowest FROM conversations').all() as [
      { lowest: number | null }
    ];
    return (row?.lowest ?? 0) - 1;
  }

  private readConversations(id?: string): Conversation[] {
    const rows = (
      id
        ? this.db.prepare('SELECT * FROM conversations WHERE id = ?').all(id)
        : this.db.prepare('SELECT * FROM conversations ORDER BY sort_order').all()
    ) as Array<Record<string, string | number | null>>;
    if (!rows.length) return [];

    const messages = (
      id
        ? this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq').all(id)
        : this.db.prepare('SELECT * FROM messages ORDER BY conversation_id, seq').all()
    ) as Array<Record<string, string | number>>;
    const byConversation = new Map<string, Conversation['messages']>();
    for (const message of messages) {
      const key = String(message.conversation_id);
      const list = byConversation.get(key) ?? [];
      list.push({
        role: message.role as Conversation['messages'][number]['role'],
        content: String(message.content)
      });
      byConversation.set(key, list);
    }

    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title ?? ''),
      threadType: (row.thread_type as Conversation['threadType']) ?? undefined,
      agentId: (row.agent_id as string | null) ?? null,
      connectionId: (row.connection_id as string | null) ?? null,
      model: (row.model as string | null) ?? null,
      presetId: (row.preset_id as string | null) ?? null,
      messages: byConversation.get(String(row.id)) ?? [],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }));
  }

  async listConversations(): Promise<Conversation[]> {
    await this.importLegacyConversations();
    return this.readConversations();
  }

  async getConversation(id: string): Promise<Conversation | undefined> {
    await this.importLegacyConversations();
    return this.readConversations(id)[0];
  }

  async saveConversation(conv: Conversation): Promise<Conversation[]> {
    await this.importLegacyConversations();
    transaction(this.db, () => this.writeConversation(conv));
    return this.readConversations();
  }

  async deleteConversation(id: string): Promise<Conversation[]> {
    await this.importLegacyConversations();
    // Messages, run records, and context snapshots cascade from the conversation row.
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    });
    return this.readConversations();
  }

  /**
   * Local full-text search over conversation titles and message bodies (US-403, US-407).
   *
   * Everything runs against the on-device SQLite file: no network call, no provider, and no
   * query text is persisted. The query is split into literal terms (`parseSearchTerms`) and
   * a conversation must satisfy EVERY term, so separate words match in any order and in
   * different messages, while a quoted phrase stays a single literal term. Each term is
   * also tested against every adjacent message pair joined by a space, so a phrase that
   * straddles a turn boundary is findable.
   *
   * Matching uses `GLOB` with a self-folded pattern so SQL agrees with the JS highlighter on
   * non-ASCII case, and glob metacharacters in the query are neutralised so a pasted
   * wildcard cannot turn into a scan-everything pattern. No pattern is ever compiled as a
   * regular expression, and every term reaches SQLite as a bound parameter.
   *
   * An FTS5 index was considered (US-1201 landed SQLite) and deliberately not used: the
   * `unicode61` tokenizer folds differently from `globPattern`/`findMatches`, which would
   * desynchronise the US-405 raw-vs-redacted match counts, and it cannot express the
   * cross-message join at all.
   */
  async searchConversations(rawQuery: string, limit = 30): Promise<ConversationSearchHit[]> {
    await this.importLegacyConversations();
    const query = normalizeQuery(rawQuery);
    const terms = parseSearchTerms(query);
    if (!terms.length) return [];
    const cap = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 30, 100));
    const patterns = terms.map(globPattern);

    // One clause per term, ANDed: title, any single message, or any adjacent message pair.
    const termClause = `(
           c.title GLOB ?
        OR EXISTS (SELECT 1 FROM messages m
                    WHERE m.conversation_id = c.id AND m.content GLOB ?)
        OR EXISTS (SELECT 1 FROM messages a
                     JOIN messages b
                       ON b.conversation_id = a.conversation_id AND b.seq = a.seq + 1
                    WHERE a.conversation_id = c.id
                      AND (a.content || ' ' || b.content) GLOB ?)
      )`;
    const conversations = this.db
      .prepare(
        `SELECT c.id, c.title, c.agent_id, c.updated_at
           FROM conversations c
          WHERE ${patterns.map(() => termClause).join(' AND ')}
          ORDER BY c.updated_at DESC
          LIMIT ?`
      )
      .all(...patterns.flatMap((pattern) => [pattern, pattern, pattern]), cap) as Array<
      Record<string, string | number | null>
    >;
    if (!conversations.length) return [];

    // Only the excerpts that are actually rendered are fetched; the total below comes from
    // a COUNT, so a hot conversation never streams thousands of bodies out of SQLite.
    const anyTerm = (column: string): string => patterns.map(() => `${column} GLOB ?`).join(' OR ');
    const messageQuery = this.db.prepare(
      `SELECT seq, role, content FROM messages
        WHERE conversation_id = ? AND (${anyTerm('content')})
        ORDER BY seq
        LIMIT ?`
    );
    const countQuery = this.db.prepare(
      `SELECT COUNT(*) AS total FROM messages
        WHERE conversation_id = ? AND (${anyTerm('content')})`
    );

    // Pairs whose JOINED text matches a term that neither message carries on its own —
    // the only hits the per-message query above structurally cannot see.
    const pairText = "(a.content || ' ' || b.content)";
    const spanningClause = patterns
      .map(() => `(${pairText} GLOB ? AND a.content NOT GLOB ? AND b.content NOT GLOB ?)`)
      .join(' OR ');
    const spanQuery = this.db.prepare(
      `SELECT a.seq AS seq, a.role AS role, ${pairText} AS content
         FROM messages a
         JOIN messages b
           ON b.conversation_id = a.conversation_id AND b.seq = a.seq + 1
        WHERE a.conversation_id = ? AND (${spanningClause})
        ORDER BY a.seq
        LIMIT ?`
    );
    const spanCountQuery = this.db.prepare(
      `SELECT COUNT(*) AS total
         FROM messages a
         JOIN messages b
           ON b.conversation_id = a.conversation_id AND b.seq = a.seq + 1
        WHERE a.conversation_id = ? AND (${spanningClause})`
    );
    const spanParams = patterns.flatMap((pattern) => [pattern, pattern, pattern]);

    return conversations.map((row) => {
      const id = String(row.id);
      // Titles are auto-derived from the opening user message, so a pasted credential can
      // land in one. Redact before highlighting so the offsets match the text we return.
      const rawTitle = String(row.title ?? '');
      const title = redact(rawTitle);
      const rows = messageQuery.all(id, ...patterns, MAX_MATCHES_PER_CONVERSATION) as Array<
        Record<string, string | number>
      >;
      const [counted] = countQuery.all(id, ...patterns) as Array<{ total: number }>;
      let matchCount = Number(counted?.total ?? rows.length);

      // Skipped once the excerpt budget is already spent: the extra scan could not change
      // what is rendered, and message-level hits already dominate the count.
      let spanning: Array<Record<string, string | number>> = [];
      if (rows.length < MAX_MATCHES_PER_CONVERSATION) {
        spanning = spanQuery.all(
          id,
          ...spanParams,
          MAX_MATCHES_PER_CONVERSATION - rows.length
        ) as Array<Record<string, string | number>>;
        const [spanned] = spanCountQuery.all(id, ...spanParams) as Array<{ total: number }>;
        matchCount += Number(spanned?.total ?? spanning.length);
      }

      const matches = [...rows, ...spanning]
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .map((message) =>
          toSearchMatch(
            Number(message.seq),
            message.role as ConversationSearchMatch['role'],
            String(message.content),
            terms
          )
        );

      return {
        conversationId: id,
        title,
        agentId: (row.agent_id as string | null) ?? null,
        updatedAt: Number(row.updated_at),
        titleHighlights: findMatches(title, terms),
        // Only the flag crosses the boundary; the redacted title text never does (US-405).
        titleRedacted: redactionHidMatch(rawTitle, title, terms),
        matches,
        matchCount
      };
    });
  }

  /**
   * Records the durable lifecycle row for one model turn (US-1202). Runs whose conversation
   * has already been deleted are skipped rather than resurrected.
   */
  recordRun(run: RunView): void {
    this.db
      .prepare(
        `INSERT INTO runs
           (id, conversation_id, agent_id, parent_run_id, root_run_id, depth, connection_id,
            model, status, error, output_summary, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?)
         ON CONFLICT (id) DO UPDATE SET
           status = excluded.status,
           error = excluded.error,
           output_summary = excluded.output_summary,
           updated_at = excluded.updated_at`
      )
      .run(
        run.id,
        run.conversationId,
        run.agentId ?? null,
        run.parentRunId ?? null,
        run.rootRunId ?? run.id,
        run.depth ?? 0,
        run.connectionId,
        run.model,
        run.status,
        run.error,
        run.outputSummary ?? null,
        run.createdAt,
        run.updatedAt,
        run.conversationId
      );
  }

  /**
   * Records what the trusted assembler actually sent for one assembly pass of a run
   * (US-1202 / US-1301). Only item ids and token counts are stored — never prompt text,
   * memory content, or credentials.
   *
   * Passes append rather than overwrite: a run assembles context once up front and again
   * for each tool round and for synthesis, and each pass is a distinct auditable record.
   * Snapshots for a run that no longer exists are skipped rather than resurrected.
   */
  recordContextSnapshot(snapshot: RunContextSnapshot): void {
    transaction(this.db, () => {
      const [next] = this.db
        .prepare(
          `SELECT COALESCE(MAX(seq) + 1, 0) AS seq FROM run_context_snapshots WHERE run_id = ?`
        )
        .all(snapshot.runId) as [{ seq: number }];
      const seq = Number(next?.seq ?? 0);
      const inserted = this.db
        .prepare(
          `INSERT INTO run_context_snapshots
             (run_id, seq, stage, context_window, completion_reserve, budget, estimated_tokens,
              dropped_messages, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM runs WHERE id = ?)`
        )
        .run(
          snapshot.runId,
          seq,
          snapshot.stage,
          snapshot.contextWindow,
          snapshot.completionReserve,
          snapshot.budget,
          snapshot.estimatedTokens,
          snapshot.droppedMessages,
          snapshot.createdAt,
          snapshot.runId
        );
      if (!inserted.changes) return;

      const item = this.db.prepare(
        'INSERT INTO run_context_items (run_id, seq, position, item_id, kind, tokens, dropped) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      snapshot.items.forEach((entry, position) => {
        item.run(snapshot.runId, seq, position, entry.id, entry.kind, entry.tokens, 0);
      });
      // Dropped rows continue the same position counter so the primary key stays unique
      // and each list keeps its own recorded order.
      (snapshot.dropped ?? []).forEach((entry, offset) => {
        const position = snapshot.items.length + offset;
        item.run(snapshot.runId, seq, position, entry.id, entry.kind, entry.tokens, 1);
      });
    });
  }

  /**
   * Every assembly pass recorded for a run, oldest first. Used by diagnostics and tests to
   * audit how context was selected across the initial, tool-round, and synthesis passes.
   */
  listContextSnapshots(runId: string): RunContextSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM run_context_snapshots WHERE run_id = ? ORDER BY seq')
      .all(runId) as Array<Record<string, string | number>>;
    if (!rows.length) return [];
    const items = this.db
      .prepare(
        'SELECT seq, item_id, kind, tokens, dropped FROM run_context_items WHERE run_id = ? ORDER BY seq, position'
      )
      .all(runId) as Array<Record<string, string | number>>;
    const bySeq = new Map<number, RunContextSnapshot['items']>();
    const droppedBySeq = new Map<number, RunContextSnapshot['items']>();
    for (const entry of items) {
      const key = Number(entry.seq);
      const target = Number(entry.dropped) ? droppedBySeq : bySeq;
      const list = target.get(key) ?? [];
      list.push({
        id: String(entry.item_id),
        kind: String(entry.kind) as RunContextSnapshot['items'][number]['kind'],
        tokens: Number(entry.tokens)
      });
      target.set(key, list);
    }
    return rows.map((row) => ({
      runId,
      stage: String(row.stage) as RunContextSnapshot['stage'],
      contextWindow: Number(row.context_window),
      completionReserve: Number(row.completion_reserve),
      budget: Number(row.budget),
      estimatedTokens: Number(row.estimated_tokens),
      droppedMessages: Number(row.dropped_messages),
      createdAt: Number(row.created_at),
      items: bySeq.get(Number(row.seq)) ?? [],
      dropped: droppedBySeq.get(Number(row.seq)) ?? []
    }));
  }

  /** The most recent context snapshot for a run, used by diagnostics and tests. */
  getContextSnapshot(runId: string): RunContextSnapshot | undefined {
    const all = this.listContextSnapshots(runId);
    return all[all.length - 1];
  }

  // ---- Conversation checkpoints (US-1303) ----

  /**
   * Stored messages with their stable ids, ordered by `seq`.
   *
   * `readConversations` deliberately projects messages down to role/content for the chat UI;
   * checkpoint provenance needs the id, so it reads the rows directly rather than widening
   * the renderer-facing shape.
   */
  listConversationMessages(conversationId: string): CheckpointMessage[] {
    const rows = this.db
      .prepare('SELECT id, seq, role, content FROM messages WHERE conversation_id = ? ORDER BY seq')
      .all(conversationId) as Array<Record<string, string | number>>;
    return rows.map((row) => ({
      id: String(row.id),
      seq: Number(row.seq),
      role: row.role as CheckpointMessage['role'],
      content: String(row.content ?? '')
    }));
  }

  private readProvenance(
    table: 'conversation_checkpoint_sources' | 'durable_context_sources',
    column: 'checkpoint_id' | 'item_id',
    ids: string[]
  ): Map<string, ProvenanceRef[]> {
    const byOwner = new Map<string, ProvenanceRef[]>();
    if (!ids.length) return byOwner;
    const rows = this.db
      .prepare(
        `SELECT ${column} AS owner, kind, ref, seq FROM ${table}
          WHERE ${column} IN (${ids.map(() => '?').join(', ')})
          ORDER BY ${column}, position`
      )
      .all(...ids) as Array<Record<string, string | number | null>>;
    for (const row of rows) {
      const owner = String(row.owner);
      const list = byOwner.get(owner) ?? [];
      const ref: ProvenanceRef = {
        kind: String(row.kind) as ProvenanceRef['kind'],
        ref: String(row.ref)
      };
      if (row.seq !== null && row.seq !== undefined) ref.seq = Number(row.seq);
      list.push(ref);
      byOwner.set(owner, list);
    }
    return byOwner;
  }

  private writeProvenance(
    table: 'conversation_checkpoint_sources' | 'durable_context_sources',
    column: 'checkpoint_id' | 'item_id',
    ownerId: string,
    sources: readonly ProvenanceRef[]
  ): void {
    this.db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(ownerId);
    const insert = this.db.prepare(
      `INSERT INTO ${table} (${column}, position, kind, ref, seq) VALUES (?, ?, ?, ?, ?)`
    );
    sources.forEach((source, position) => {
      insert.run(ownerId, position, source.kind, source.ref, source.seq ?? null);
    });
  }

  /** Checkpoint summaries for a conversation, oldest range first. */
  listCheckpoints(conversationId: string): ConversationCheckpoint[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM conversation_checkpoints WHERE conversation_id = ? ORDER BY start_seq, end_seq'
      )
      .all(conversationId) as Array<Record<string, string | number | null>>;
    if (!rows.length) return [];
    const sources = this.readProvenance(
      'conversation_checkpoint_sources',
      'checkpoint_id',
      rows.map((row) => String(row.id))
    );
    return rows.map((row) => ({
      id: String(row.id),
      conversationId: String(row.conversation_id),
      startSeq: Number(row.start_seq),
      endSeq: Number(row.end_seq),
      messageCount: Number(row.message_count),
      summary: String(row.summary ?? ''),
      method: String(row.method) as ConversationCheckpoint['method'],
      model: (row.model as string | null) ?? null,
      version: Number(row.version),
      sources: sources.get(String(row.id)) ?? [],
      createdAt: Number(row.created_at)
    }));
  }

  /**
   * Persists one checkpoint. The covered raw messages are never modified or removed — a
   * checkpoint is an additional record, not a replacement for the turns it describes.
   *
   * Re-summarizing an identical range replaces the previous checkpoint for that range
   * rather than stacking duplicates, and the oldest checkpoints are pruned once a
   * conversation exceeds `MAX_CHECKPOINTS_PER_CONVERSATION`, so this table stays bounded.
   */
  saveCheckpoint(checkpoint: ConversationCheckpoint): ConversationCheckpoint[] {
    transaction(this.db, () => {
      const inserted = this.db
        .prepare(
          `INSERT INTO conversation_checkpoints
             (id, conversation_id, start_seq, end_seq, message_count, summary, method, model,
              version, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?)
           ON CONFLICT (conversation_id, start_seq, end_seq) DO UPDATE SET
             summary = excluded.summary,
             method = excluded.method,
             model = excluded.model,
             version = excluded.version,
             message_count = excluded.message_count,
             created_at = excluded.created_at`
        )
        .run(
          checkpoint.id,
          checkpoint.conversationId,
          checkpoint.startSeq,
          checkpoint.endSeq,
          checkpoint.messageCount,
          redact(String(checkpoint.summary ?? '')),
          checkpoint.method,
          checkpoint.model ?? null,
          checkpoint.version,
          checkpoint.createdAt,
          checkpoint.conversationId
        );
      if (!inserted.changes) return;

      // The conflict path keeps the pre-existing row id, so provenance is rewritten against
      // whichever id actually owns the range.
      const [owner] = this.db
        .prepare(
          'SELECT id FROM conversation_checkpoints WHERE conversation_id = ? AND start_seq = ? AND end_seq = ?'
        )
        .all(checkpoint.conversationId, checkpoint.startSeq, checkpoint.endSeq) as Array<{
        id: string;
      }>;
      if (owner) {
        this.writeProvenance(
          'conversation_checkpoint_sources',
          'checkpoint_id',
          owner.id,
          checkpoint.sources ?? []
        );
      }

      this.db
        .prepare(
          `DELETE FROM conversation_checkpoints
            WHERE conversation_id = ?
              AND id NOT IN (
                SELECT id FROM conversation_checkpoints
                 WHERE conversation_id = ?
                 ORDER BY start_seq DESC, end_seq DESC
                 LIMIT ?
              )`
        )
        .run(
          checkpoint.conversationId,
          checkpoint.conversationId,
          MAX_CHECKPOINTS_PER_CONVERSATION
        );
    });
    return this.listCheckpoints(checkpoint.conversationId);
  }

  // ---- Durable facts, decisions, and corrections (US-1304) ----

  /**
   * Every durable item recorded for a conversation, including superseded and retracted rows.
   * Retrieval is deliberately scoped to one conversation: cross-conversation retrieval stays
   * disabled in the first release.
   */
  listDurableContext(conversationId: string): DurableContextItem[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM durable_context_items WHERE conversation_id = ? ORDER BY created_at, id'
      )
      .all(conversationId) as Array<Record<string, string | number | null>>;
    if (!rows.length) return [];
    const sources = this.readProvenance(
      'durable_context_sources',
      'item_id',
      rows.map((row) => String(row.id))
    );
    return rows.map((row) => ({
      id: String(row.id),
      conversationId: String(row.conversation_id),
      agentId: (row.agent_id as string | null) ?? null,
      scope: String(row.scope) as DurableContextItem['scope'],
      kind: String(row.kind) as DurableContextItem['kind'],
      content: String(row.content ?? ''),
      importance: Number(row.importance),
      confidence: Number(row.confidence),
      sources: sources.get(String(row.id)) ?? [],
      supersedes: (row.supersedes as string | null) ?? null,
      supersededBy: (row.superseded_by as string | null) ?? null,
      status: String(row.status) as DurableContextItem['status'],
      expiresAt: row.expires_at === null ? null : Number(row.expires_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }));
  }

  /**
   * Records a confirmed fact, decision, or correction.
   *
   * When the item supersedes an earlier one, both rows are written in a single transaction:
   * the new row is inserted `active`, and the row it replaces is marked `superseded` with a
   * `superseded_by` link. The stale value is never deleted, so the change stays auditable,
   * but selection stops injecting it immediately.
   */
  saveDurableContextItem(draft: DurableContextItem): DurableContextItem[] {
    const item = normalizeDurableItem(draft, { createId: () => draft.id || randomUUID() });
    return transaction(this.db, () => {
      const existing = this.listDurableContext(item.conversationId);
      const isUpdate = existing.some((candidate) => candidate.id === item.id);
      if (!isUpdate && existing.length >= MAX_DURABLE_ITEMS_PER_CONVERSATION) {
        throw new Error(
          `This conversation already holds the maximum of ${MAX_DURABLE_ITEMS_PER_CONVERSATION} durable context items.`
        );
      }
      const { next, superseded } = supersede(existing, item, item.updatedAt);

      const write = this.db.prepare(
        `INSERT INTO durable_context_items
           (id, conversation_id, agent_id, scope, kind, content, importance, confidence,
            supersedes, superseded_by, status, expires_at, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?)
         ON CONFLICT (id) DO UPDATE SET
           agent_id = excluded.agent_id,
           scope = excluded.scope,
           kind = excluded.kind,
           content = excluded.content,
           importance = excluded.importance,
           confidence = excluded.confidence,
           supersedes = excluded.supersedes,
           superseded_by = excluded.superseded_by,
           status = excluded.status,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`
      );
      const inserted = write.run(
        next.id,
        next.conversationId,
        next.agentId,
        next.scope,
        next.kind,
        next.content,
        next.importance,
        next.confidence,
        next.supersedes,
        next.supersededBy,
        next.status,
        next.expiresAt,
        next.createdAt,
        next.updatedAt,
        next.conversationId
      );
      if (!inserted.changes) return this.listDurableContext(item.conversationId);
      this.writeProvenance('durable_context_sources', 'item_id', next.id, next.sources);

      const mark = this.db.prepare(
        `UPDATE durable_context_items
            SET status = ?, superseded_by = ?, updated_at = ?
          WHERE id = ?`
      );
      for (const stale of superseded) {
        mark.run(stale.status, stale.supersededBy, stale.updatedAt, stale.id);
      }
      return this.listDurableContext(item.conversationId);
    });
  }

  /** Lists durable run records, newest first. */
  listRuns(limit = 100): RunView[] {
    const rows = this.db
      .prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(Math.trunc(limit), 1_000))) as Array<
      Record<string, string | number | null>
    >;
    return rows.map((row) => ({
      id: String(row.id),
      streamId: '',
      idempotencyKey: '',
      conversationId: String(row.conversation_id ?? ''),
      agentId: (row.agent_id as string | null) ?? null,
      parentRunId: (row.parent_run_id as string | null) ?? null,
      rootRunId: (row.root_run_id as string | null) ?? undefined,
      depth: Number(row.depth ?? 0),
      connectionId: String(row.connection_id ?? ''),
      model: String(row.model ?? ''),
      status: row.status as RunView['status'],
      error: (row.error as string | null) ?? null,
      outputSummary: (row.output_summary as string | null) ?? undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }));
  }

  listApiTraces(): Promise<ApiTrace[]> {
    return readJson<ApiTrace[]>(this.tracesFile, []);
  }

  async saveApiTrace(trace: ApiTrace): Promise<ApiTrace[]> {
    return updateJson<ApiTrace[]>(this.tracesFile, [], (current) => {
      const list = [...current];
      const idx = list.findIndex((item) => item.id === trace.id);
      if (idx >= 0) list[idx] = trace;
      else list.unshift(trace);
      return list;
    });
  }

  async clearApiTraces(): Promise<ApiTrace[]> {
    return updateJson<ApiTrace[]>(this.tracesFile, [], () => []);
  }

  async clearApiTracesScope(scope: { agentId?: string; runId?: string }): Promise<ApiTrace[]> {
    return updateJson<ApiTrace[]>(this.tracesFile, [], (current) =>
      current.filter((trace) => {
        if (scope.agentId && trace.context.agentId === scope.agentId) return false;
        if (scope.runId && (trace.id === scope.runId || trace.streamId === scope.runId))
          return false;
        return true;
      })
    );
  }

  async listAgents(): Promise<AgentConfig[]> {
    await this.ensureAgentMigration();
    await this.agentMutationQueue;
    if (!this.agentsCache) {
      const stored = await readJson<PersistedAgent[]>(this.agentsFile, []);
      this.agentsCache = normalizeTeam(stored.map(toAgentShell));
    }
    return this.agentsCache.map((agent) => ({ ...agent, delegatesTo: [...agent.delegatesTo] }));
  }

  async getAgent(id: string): Promise<AgentConfig | undefined> {
    const agent = (await this.listAgents()).find((candidate) => candidate.id === id);
    if (!agent) return undefined;
    return { ...agent, soul: await this.getAgentSoul(id) };
  }

  async getAgentSoul(id: string): Promise<string> {
    const path = this.resolveSoulPath(id);
    try {
      return await fs.readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Agent SOUL.md is missing: ${id}`);
      }
      throw error;
    }
  }

  async saveAgent(agent: AgentConfig): Promise<AgentConfig[]> {
    await this.ensureAgentMigration();
    return this.queueAgentMutation(async () => {
      const soulPath = this.resolveSoulPath(agent.id);
      let previousSoul: string | null = null;
      try {
        previousSoul = await fs.readFile(soulPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }

      const stored = await readJson<PersistedAgent[]>(this.agentsFile, []);
      const list = normalizeTeam(stored.map(toAgentShell));
      const normalizedAgent = {
        ...agent,
        soulPath: soulPathFor(agent.id),
        capabilities: capabilityManifest(agent)
      };
      const idx = list.findIndex((candidate) => candidate.id === agent.id);
      if (idx >= 0) list[idx] = normalizedAgent;
      else list.push(normalizedAgent);
      const normalized = normalizeTeam(list);
      validateTeam(normalized);

      await atomicWriteText(soulPath, agent.soul);
      try {
        await writeJson(this.agentsFile, normalized.map(toPersistedAgent));
      } catch (error) {
        if (previousSoul === null) await fs.rm(soulPath, { force: true });
        else await atomicWriteText(soulPath, previousSoul);
        throw error;
      }
      this.agentsCache = normalized.map((candidate) => ({ ...candidate, soul: '' }));
      return this.agentsCache.map((candidate) => ({
        ...candidate,
        delegatesTo: [...candidate.delegatesTo]
      }));
    });
  }

  async deleteAgent(id: string): Promise<AgentConfig[]> {
    await this.ensureAgentMigration();
    return this.queueAgentMutation(async () => {
      const stored = await readJson<PersistedAgent[]>(this.agentsFile, []);
      const list = normalizeTeam(stored.map(toAgentShell));
      const index = list.findIndex((agent) => agent.id === id);
      if (index < 0) return list;
      list[index] = { ...list[index], archived: true, updatedAt: Date.now() };
      const normalized = normalizeTeam(list);
      validateTeam(normalized);
      await writeJson(this.agentsFile, normalized.map(toPersistedAgent));
      this.agentsCache = normalized;
      return normalized.map((candidate) => ({
        ...candidate,
        delegatesTo: [...candidate.delegatesTo]
      }));
    });
  }

  private async ensureAgentMigration(): Promise<void> {
    if (!this.agentMigration) {
      this.agentMigration = this.queueAgentMutation(async () => {
        const stored = await readJson<PersistedAgent[]>(this.agentsFile, []);
        const needsMigration = stored.some(
          (agent) =>
            Object.prototype.hasOwnProperty.call(agent, 'soul') ||
            agent.soulPath !== soulPathFor(agent.id) ||
            !agent.capabilities
        );
        if (!needsMigration) return;

        for (const agent of stored) {
          if (!Object.prototype.hasOwnProperty.call(agent, 'soul')) continue;
          const path = this.resolveSoulPath(agent.id);
          try {
            await fs.access(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            await atomicWriteText(path, agent.soul ?? '');
          }
        }
        const migrated = await Promise.all(
          stored.map(async (agent) => {
            const shell = toAgentShell(agent);
            const soul = await fs.readFile(this.resolveSoulPath(agent.id), 'utf8');
            return { ...shell, capabilities: capabilityManifest({ ...shell, soul }) };
          })
        );
        const normalized = normalizeTeam(migrated);
        await writeJson(this.agentsFile, normalized.map(toPersistedAgent));
        this.agentsCache = normalized;
      });
    }
    await this.agentMigration;
  }

  private resolveSoulPath(agentId: string): string {
    if (!SAFE_AGENT_ID.test(agentId)) throw new Error('Invalid agent id.');
    const path = resolve(this.root, soulPathFor(agentId));
    const relativePath = relative(this.root, path);
    if (
      relativePath.startsWith(`..${sep}`) ||
      relativePath === '..' ||
      relativePath.startsWith(sep)
    ) {
      throw new Error('Agent soul path is outside the managed root.');
    }
    return path;
  }

  private queueAgentMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.agentMutationQueue.then(operation);
    this.agentMutationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private importLegacyTasks(): Promise<void> {
    if (!this.taskImport) {
      this.taskImport = this.runTaskImport().catch((error: unknown) => {
        this.taskImport = null;
        throw error;
      });
    }
    return this.taskImport;
  }

  private async runTaskImport(): Promise<void> {
    if (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(TASKS_IMPORT_KEY)) return;

    let raw: string | null = null;
    try {
      raw = await fs.readFile(this.tasksFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    let legacy: AgentTask[] = [];
    if (raw !== null) {
      try {
        legacy = JSON.parse(raw) as AgentTask[];
      } catch {
        const backup = await fs.readFile(`${this.tasksFile}.bak`, 'utf8').catch(() => {
          throw new Error('Stored data is corrupt and no valid backup is available: tasks.json');
        });
        legacy = JSON.parse(backup) as AgentTask[];
      }
      if (!Array.isArray(legacy)) legacy = [];
      await writePreMigrationBackup(this.tasksFile, raw);
    }

    const valid = legacy.filter(
      (task): task is AgentTask =>
        Boolean(task) && typeof task?.id === 'string' && task.id.length > 0
    );

    transaction(this.db, () => {
      const baseline = this.countRows('tasks');
      // A pre-SQLite card can name a project or swimlane that has no row here. Unfiling it
      // mirrors the schema's ON DELETE SET NULL rule and keeps the work, instead of failing
      // the whole migration on a foreign key and leaving the board permanently unopenable.
      const prepared = valid.map((task, index) => ({
        ...task,
        projectId: this.rowExists('projects', task.projectId) ? task.projectId : null,
        swimlaneId: this.rowExists('swimlanes', task.swimlaneId) ? task.swimlaneId : null,
        sortOrder: index
      }));
      prepared.forEach((task) => {
        this.writeTask(task);
      });
      this.verifyTaskImport(prepared, baseline);
      this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        TASKS_IMPORT_KEY,
        JSON.stringify({
          at: Date.now(),
          tasks: prepared.length,
          skipped: legacy.length - valid.length,
          unfiled: prepared.filter(
            (task, index) =>
              task.projectId !== (valid[index].projectId ?? null) ||
              task.swimlaneId !== (valid[index].swimlaneId ?? null)
          ).length
        })
      );
    });
  }

  /** True when `id` names an existing row in a fixed, non-user-supplied table. */
  private rowExists(table: 'projects' | 'swimlanes', id: string | null | undefined): boolean {
    if (!id) return false;
    return Boolean(this.db.prepare(`SELECT 1 AS present FROM ${table} WHERE id = ?`).get(id));
  }

  /**
   * Fail-closed verification of the one-time tasks.json import (US-1201). Compares the row
   * count as a delta against the pre-import baseline and every card's key fields against the
   * source entry; throwing rolls the enclosing transaction back and leaves the JSON canonical.
   */
  private verifyTaskImport(expected: AgentTask[], baseline: number): void {
    const ids = expected.map((task) => task.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error(
        'tasks.json contains duplicate task ids; nothing was imported and the file is unchanged.'
      );
    }

    const added = this.countRows('tasks') - baseline;
    if (added !== expected.length) {
      throw new Error(
        `Migration verification failed: expected ${expected.length} new task row(s), found ${added}; nothing was imported.`
      );
    }

    const read = this.db.prepare(
      'SELECT title, status, priority, project_id, swimlane_id FROM tasks WHERE id = ?'
    );
    for (const task of expected) {
      const stored = read.get(task.id) as
        | {
            title: string;
            status: string;
            priority: string;
            project_id: string | null;
            swimlane_id: string | null;
          }
        | undefined;
      if (!stored) {
        throw new Error(
          `Migration verification failed: task ${task.id} was not written; nothing was imported.`
        );
      }
      if (
        String(stored.title) !== (task.title ?? '') ||
        stored.status !== task.status ||
        stored.priority !== task.priority ||
        (stored.project_id ?? null) !== (task.projectId ?? null) ||
        (stored.swimlane_id ?? null) !== (task.swimlaneId ?? null)
      ) {
        throw new Error(
          `Migration verification failed: task ${task.id} was stored with different key fields; nothing was imported.`
        );
      }
    }
  }

  private writeProject(project: Project, sortOrder?: number): void {
    const existing = this.db
      .prepare('SELECT sort_order FROM projects WHERE id = ?')
      .get(project.id) as { sort_order: number } | undefined;
    const [tail] = this.db.prepare('SELECT MAX(sort_order) AS highest FROM projects').all() as [
      { highest: number | null }
    ];
    const order = sortOrder ?? existing?.sort_order ?? (tail?.highest ?? -1) + 1;
    const createdAt = Number(project.createdAt) || Date.now();

    this.db
      .prepare(
        `INSERT INTO projects
           (id, name, description, repo, icon, color, archived, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           repo = excluded.repo,
           icon = excluded.icon,
           color = excluded.color,
           archived = excluded.archived,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`
      )
      .run(
        project.id,
        project.name,
        project.description ?? '',
        project.repo ?? null,
        project.icon ?? null,
        project.color ?? null,
        project.archived ? 1 : 0,
        order,
        createdAt,
        Number(project.updatedAt) || createdAt
      );
  }

  private readProjects(id?: string): Project[] {
    const rows = (
      id
        ? this.db.prepare('SELECT * FROM projects WHERE id = ?').all(id)
        : this.db.prepare('SELECT * FROM projects ORDER BY sort_order, created_at').all()
    ) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name ?? ''),
      description: String(row.description ?? ''),
      repo: (row.repo as string | null) ?? null,
      icon: (row.icon as string | null) ?? null,
      color: (row.color as string | null) ?? null,
      archived: Number(row.archived) === 1,
      sortOrder: Number(row.sort_order),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }));
  }

  private writeTask(task: AgentTask): void {
    const existing = this.db.prepare('SELECT sort_order FROM tasks WHERE id = ?').get(task.id) as
      { sort_order: number } | undefined;
    const order =
      Number.isFinite(task.sortOrder) && task.sortOrder !== undefined
        ? Number(task.sortOrder)
        : (existing?.sort_order ??
          this.nextTaskOrder(task.projectId ?? null, task.swimlaneId ?? null, task.status));
    const createdAt = Number(task.createdAt) || Date.now();

    this.db
      .prepare(
        `INSERT INTO tasks
           (id, project_id, swimlane_id, title, description, status, priority, agent_id,
            conversation_id, current_run_id, last_error, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           project_id = excluded.project_id,
           swimlane_id = excluded.swimlane_id,
           title = excluded.title,
           description = excluded.description,
           status = excluded.status,
           priority = excluded.priority,
           agent_id = excluded.agent_id,
           conversation_id = excluded.conversation_id,
           current_run_id = excluded.current_run_id,
           last_error = excluded.last_error,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`
      )
      .run(
        task.id,
        task.projectId ?? null,
        task.swimlaneId ?? null,
        task.title ?? '',
        task.description ?? '',
        task.status,
        task.priority,
        task.agentId ?? null,
        task.conversationId ?? null,
        task.currentRunId ?? null,
        task.lastError ?? null,
        order,
        createdAt,
        Number(task.updatedAt) || createdAt
      );
  }

  /** Next free position at the bottom of a (project, swimlane, status) column. */
  private nextTaskOrder(
    projectId: string | null,
    swimlaneId: string | null,
    status: TaskStatus
  ): number {
    const [row] = this.db
      .prepare(
        `SELECT MAX(sort_order) AS highest FROM tasks
         WHERE status = ? AND project_id IS ? AND swimlane_id IS ?`
      )
      .all(status, projectId, swimlaneId) as [{ highest: number | null }];
    return (row?.highest ?? -1) + 1;
  }

  private readTasks(id?: string): AgentTask[] {
    const rows = (
      id
        ? this.db.prepare('SELECT * FROM tasks WHERE id = ?').all(id)
        : this.db.prepare('SELECT * FROM tasks ORDER BY sort_order, created_at').all()
    ) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title ?? ''),
      description: String(row.description ?? ''),
      status: row.status as AgentTask['status'],
      priority: row.priority as AgentTask['priority'],
      projectId: (row.project_id as string | null) ?? null,
      swimlaneId: (row.swimlane_id as string | null) ?? null,
      agentId: (row.agent_id as string | null) ?? null,
      conversationId: (row.conversation_id as string | null) ?? null,
      currentRunId: (row.current_run_id as string | null) ?? null,
      lastError: (row.last_error as string | null) ?? null,
      sortOrder: Number(row.sort_order),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }));
  }

  private writeSwimlane(lane: Swimlane, sortOrder?: number): void {
    const existing = this.db
      .prepare('SELECT sort_order FROM swimlanes WHERE id = ?')
      .get(lane.id) as { sort_order: number } | undefined;
    const [tail] = this.db
      .prepare('SELECT MAX(sort_order) AS highest FROM swimlanes WHERE project_id = ?')
      .all(lane.projectId) as [{ highest: number | null }];
    const order = sortOrder ?? existing?.sort_order ?? (tail?.highest ?? -1) + 1;
    const createdAt = Number(lane.createdAt) || Date.now();

    this.db
      .prepare(
        `INSERT INTO swimlanes (id, project_id, name, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           project_id = excluded.project_id,
           name = excluded.name,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`
      )
      .run(
        lane.id,
        lane.projectId,
        lane.name,
        order,
        createdAt,
        Number(lane.updatedAt) || createdAt
      );
  }

  private readSwimlanes(id?: string): Swimlane[] {
    const rows = (
      id
        ? this.db.prepare('SELECT * FROM swimlanes WHERE id = ?').all(id)
        : this.db.prepare('SELECT * FROM swimlanes ORDER BY sort_order, created_at').all()
    ) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id ?? ''),
      name: String(row.name ?? ''),
      sortOrder: Number(row.sort_order),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }));
  }

  async listSwimlanes(): Promise<Swimlane[]> {
    return this.readSwimlanes();
  }

  async getSwimlane(id: string): Promise<Swimlane | undefined> {
    return this.readSwimlanes(id)[0];
  }

  async saveSwimlane(lane: Swimlane): Promise<Swimlane[]> {
    transaction(this.db, () => this.writeSwimlane(lane));
    return this.readSwimlanes();
  }

  /** Deleting a swimlane unfiles its cards (ON DELETE SET NULL) rather than destroying them. */
  async deleteSwimlane(id: string): Promise<Swimlane[]> {
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM swimlanes WHERE id = ?').run(id);
    });
    return this.readSwimlanes();
  }

  async listProjects(): Promise<Project[]> {
    return this.readProjects();
  }

  async getProject(id: string): Promise<Project | undefined> {
    return this.readProjects(id)[0];
  }

  async saveProject(project: Project): Promise<Project[]> {
    transaction(this.db, () => this.writeProject(project));
    return this.readProjects();
  }

  /** Deleting a project unfiles its cards (ON DELETE SET NULL) rather than destroying them. */
  async deleteProject(id: string): Promise<Project[]> {
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    });
    return this.readProjects();
  }

  async listTasks(): Promise<AgentTask[]> {
    await this.importLegacyTasks();
    return this.readTasks();
  }

  async getTask(id: string): Promise<AgentTask | undefined> {
    await this.importLegacyTasks();
    return this.readTasks(id)[0];
  }

  async saveTask(task: AgentTask): Promise<AgentTask[]> {
    await this.importLegacyTasks();
    transaction(this.db, () => this.writeTask(task));
    return this.readTasks();
  }

  /** Moves a card to the end of another column, optionally reassigning its project/swimlane. */
  async moveTask(
    id: string,
    target: { status: TaskStatus; projectId?: string | null; swimlaneId?: string | null }
  ): Promise<AgentTask[]> {
    await this.importLegacyTasks();
    const task = this.readTasks(id)[0];
    if (!task) throw new Error('Task not found.');
    const projectId = target.projectId === undefined ? task.projectId : target.projectId;
    // A swimlane belongs to one project; moving projects without saying otherwise unfiles it.
    const swimlaneId =
      target.swimlaneId !== undefined
        ? target.swimlaneId
        : projectId === task.projectId
          ? task.swimlaneId
          : null;
    transaction(this.db, () => {
      this.writeTask({
        ...task,
        projectId,
        swimlaneId,
        status: target.status,
        sortOrder: this.nextTaskOrder(projectId, swimlaneId, target.status),
        updatedAt: Date.now()
      });
    });
    return this.readTasks();
  }

  async deleteTask(id: string): Promise<AgentTask[]> {
    await this.importLegacyTasks();
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    });
    return this.readTasks();
  }

  listSchedules(): Promise<AgentSchedule[]> {
    return readJson<AgentSchedule[]>(this.schedulesFile, []);
  }

  async getSchedule(id: string): Promise<AgentSchedule | undefined> {
    return (await this.listSchedules()).find((schedule) => schedule.id === id);
  }

  async saveSchedule(schedule: AgentSchedule): Promise<AgentSchedule[]> {
    const list = await this.listSchedules();
    const index = list.findIndex((item) => item.id === schedule.id);
    if (index >= 0) list[index] = schedule;
    else list.unshift(schedule);
    await writeJson(this.schedulesFile, list);
    return list;
  }

  async deleteSchedule(id: string): Promise<AgentSchedule[]> {
    const list = (await this.listSchedules()).filter((schedule) => schedule.id !== id);
    await writeJson(this.schedulesFile, list);
    return list;
  }

  listPipelines(): Promise<AgentPipeline[]> {
    return readJson<AgentPipeline[]>(this.pipelinesFile, []);
  }

  async getPipeline(id: string): Promise<AgentPipeline | undefined> {
    return (await this.listPipelines()).find((pipeline) => pipeline.id === id);
  }

  async savePipeline(pipeline: AgentPipeline): Promise<AgentPipeline[]> {
    const list = await this.listPipelines();
    const index = list.findIndex((item) => item.id === pipeline.id);
    if (index >= 0) list[index] = pipeline;
    else list.unshift(pipeline);
    await writeJson(this.pipelinesFile, list);
    return list;
  }

  async deletePipeline(id: string): Promise<AgentPipeline[]> {
    const list = (await this.listPipelines()).filter((pipeline) => pipeline.id !== id);
    await writeJson(this.pipelinesFile, list);
    return list;
  }

  listPipelineExecutions(): Promise<PipelineExecution[]> {
    return readJson<PipelineExecution[]>(this.pipelineExecutionsFile, []);
  }

  async getPipelineExecution(id: string): Promise<PipelineExecution | undefined> {
    return (await this.listPipelineExecutions()).find((execution) => execution.id === id);
  }

  async savePipelineExecution(execution: PipelineExecution): Promise<PipelineExecution[]> {
    const list = await this.listPipelineExecutions();
    const index = list.findIndex((item) => item.id === execution.id);
    if (index >= 0) list[index] = execution;
    else list.unshift(execution);
    await writeJson(this.pipelineExecutionsFile, list);
    return list;
  }

  listArtifacts(): Promise<RunArtifact[]> {
    return readJson<RunArtifact[]>(this.artifactsFile, []);
  }

  async saveArtifact(artifact: RunArtifact): Promise<RunArtifact[]> {
    const list = await this.listArtifacts();
    const index = list.findIndex((item) => item.id === artifact.id);
    if (index >= 0) list[index] = artifact;
    else list.unshift(artifact);
    await writeJson(this.artifactsFile, list);
    return list;
  }

  listToolActions(): Promise<ToolAction[]> {
    return readJson<ToolAction[]>(this.toolActionsFile, []);
  }

  async saveToolAction(action: ToolAction): Promise<ToolAction[]> {
    const list = await this.listToolActions();
    const index = list.findIndex((item) => item.id === action.id);
    if (index >= 0) list[index] = action;
    else list.unshift(action);
    await writeJson(this.toolActionsFile, list);
    return list;
  }

  /**
   * Durable tool evidence (US-1403). Records are pruned on every read and write: evidence is
   * scoped third-party output, so it expires on its own schedule instead of accumulating
   * forever, and the file is additionally capped so a chatty tool cannot grow it without
   * bound. Content is already redacted and length-bounded by `sanitizeToolResult`.
   */
  async listToolEvidence(runId?: string, now = Date.now()): Promise<ToolEvidence[]> {
    const list = await readJson<ToolEvidence[]>(this.toolEvidenceFile, []);
    const live = list.filter((item) => Number(item?.expiresAt) > now);
    return runId ? live.filter((item) => item.runId === runId) : live;
  }

  async saveToolEvidence(evidence: ToolEvidence, now = Date.now()): Promise<ToolEvidence[]> {
    const live = await this.listToolEvidence(undefined, now);
    const next = [evidence, ...live.filter((item) => item.id !== evidence.id)].slice(
      0,
      MAX_TOOL_EVIDENCE_RECORDS
    );
    await writeJson(this.toolEvidenceFile, next);
    return next;
  }
  listApprovals(): Promise<Approval[]> {
    return readJson<Approval[]>(this.approvalsFile, []);
  }
  async getApproval(id: string): Promise<Approval | undefined> {
    return (await this.listApprovals()).find((approval) => approval.id === id);
  }

  async saveApproval(approval: Approval): Promise<Approval[]> {
    const list = await this.listApprovals();
    const index = list.findIndex((item) => item.id === approval.id);
    if (index >= 0) list[index] = approval;
    else list.unshift(approval);
    await writeJson(this.approvalsFile, list);
    return list;
  }

  listSkills(): Promise<SkillDefinition[]> {
    return readJson<SkillDefinition[]>(this.skillsFile, []);
  }

  async saveSkill(skill: SkillDefinition): Promise<SkillDefinition[]> {
    const list = await this.listSkills();
    const index = list.findIndex((item) => item.id === skill.id);
    if (index >= 0) list[index] = skill;
    else list.unshift(skill);
    await writeJson(this.skillsFile, list);
    return list;
  }

  async deleteSkill(id: string): Promise<SkillDefinition[]> {
    const list = (await this.listSkills()).filter((skill) => skill.id !== id);
    await writeJson(this.skillsFile, list);
    return list;
  }

  async getSettings(): Promise<AppSettings> {
    const partial = await readJson<Partial<AppSettings>>(this.settingsFile, {});
    const storedTheme: unknown = partial.theme;
    const settings: AppSettings = {
      theme:
        storedTheme === 'neon-blue'
          ? 'graphite-blue'
          : isAppTheme(storedTheme)
            ? storedTheme
            : DEFAULT_APP_THEME,
      experimentalCopilot: partial.experimentalCopilot === true,
      activeConnectionId:
        typeof partial.activeConnectionId === 'string' ? partial.activeConnectionId : null,
      activeModel: typeof partial.activeModel === 'string' ? partial.activeModel : null,
      llmWikiPath: typeof partial.llmWikiPath === 'string' ? partial.llmWikiPath : null,
      githubClientId:
        typeof partial.githubClientId === 'string'
          ? partial.githubClientId
          : DEFAULT_SETTINGS.githubClientId,
      // Anything other than an explicit `true` leaves the update check off.
      autoUpdateEnabled: partial.autoUpdateEnabled === true,
      // Same rule for voice: a truthy-looking stored value is not consent.
      speakRepliesEnabled: partial.speakRepliesEnabled === true,
      speechVoiceUri: typeof partial.speechVoiceUri === 'string' ? partial.speechVoiceUri : null,
      speechRate: clampSpeechRate(partial.speechRate),
      speechLang: typeof partial.speechLang === 'string' ? partial.speechLang : null,
      // An unrecognised engine falls back to the platform one, which never sends text out.
      speechEngine: partial.speechEngine === 'neural' ? 'neural' : 'system',
      speechConnectionId:
        typeof partial.speechConnectionId === 'string' ? partial.speechConnectionId : null,
      speechModel: typeof partial.speechModel === 'string' ? partial.speechModel : null,
      voiceInputEnabled: partial.voiceInputEnabled === true,
      voiceConnectionId:
        typeof partial.voiceConnectionId === 'string' ? partial.voiceConnectionId : null,
      voiceModel: typeof partial.voiceModel === 'string' ? partial.voiceModel : null,
      voiceRemoteAudioAllowed: partial.voiceRemoteAudioAllowed === true,
      // And for acting unattended: a corrupt or hand-edited settings file cannot leave an
      // agent running in the background (US-1603).
      backgroundSchedulesEnabled: partial.backgroundSchedulesEnabled === true,
      // Anything that is not a finite timestamp means "never onboarded", so a corrupt file
      // reopens the wizard rather than hiding it forever.
      onboardingCompletedAt:
        typeof partial.onboardingCompletedAt === 'number' &&
        Number.isFinite(partial.onboardingCompletedAt)
          ? partial.onboardingCompletedAt
          : null
    };
    if (JSON.stringify(partial) !== JSON.stringify(settings)) {
      await writeJson(this.settingsFile, settings);
    }
    return settings;
  }

  async setSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    if (patch.theme !== undefined && !isAppTheme(patch.theme)) {
      throw new Error(`Unsupported theme: ${String(patch.theme)}`);
    }
    const next = { ...(await this.getSettings()), ...patch };
    await writeJson(this.settingsFile, next);
    return next;
  }

  /**
   * Marks an install that predates the setup wizard as already onboarded.
   *
   * A root orchestrator can only exist because someone built this team, so reopening
   * first-run setup on upgrade would interrupt a configured user with steps they finished
   * long ago. An install with no orchestrator is left alone: it genuinely has not been set
   * up, and the wizard is exactly what it needs.
   */
  async backfillOnboardingCompletion(now = Date.now()): Promise<AppSettings> {
    const settings = await this.getSettings();
    if (settings.onboardingCompletedAt !== null) return settings;
    const configured = (await this.listAgents()).some(
      (agent) => agent.role === 'orchestrator' && !agent.archived
    );
    return configured ? this.setSettings({ onboardingCompletedAt: now }) : settings;
  }

  async queryLocalData(query: LocalDataQuery): Promise<LocalDataResult> {
    const readers: Record<LocalDataCollection, () => Promise<unknown[]>> = {
      connections: () => this.listConnections(),
      'mcp-servers': () => this.listMcpServers(),
      conversations: () => this.listConversations(),
      agents: () => this.listAgents(),
      tasks: () => this.listTasks(),
      schedules: () => this.listSchedules(),
      pipelines: () => this.listPipelines(),
      'pipeline-executions': () => this.listPipelineExecutions(),
      artifacts: () => this.listArtifacts(),
      'tool-actions': () => this.listToolActions(),
      'tool-evidence': () => this.listToolEvidence(),
      approvals: () => this.listApprovals(),
      skills: () => this.listSkills(),
      traces: () => this.listApiTraces(),
      settings: async () => [await this.getSettings()]
    };
    const read = readers[query.collection];
    if (!read) throw new Error('Invalid local data collection.');

    const rows = (await read()) as Record<string, unknown>[];
    const search = query.search?.trim().toLocaleLowerCase() ?? '';
    const matchedRows = search
      ? rows.filter((row) => JSON.stringify(row).toLocaleLowerCase().includes(search))
      : rows;
    const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? 100), 500));
    const resultRows = matchedRows.slice(0, limit);

    return {
      collection: query.collection,
      rows: resultRows,
      total: rows.length,
      matched: matchedRows.length,
      returned: resultRows.length,
      truncated: resultRows.length < matchedRows.length,
      source: query.collection === 'conversations' ? 'sqlite' : 'json'
    };
  }
}
