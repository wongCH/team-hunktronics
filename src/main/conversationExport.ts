import type {
  AgentConfig,
  ConnectionConfig,
  Conversation,
  ConversationExportFormat
} from '@shared/types';
import { redact } from './mcpService';

export interface ConversationExportContext {
  /** Display label of the connection the conversation last ran on, when it still exists. */
  connectionLabel?: string | null;
  /** Display name of the agent the conversation belongs to, when it still exists. */
  agentName?: string | null;
  /** Overridable for deterministic tests. */
  exportedAt?: number;
}

export const EXPORT_FORMAT_EXTENSION: Record<ConversationExportFormat, string> = {
  markdown: 'md',
  json: 'json'
};

const ROLE_HEADING: Record<Conversation['messages'][number]['role'], string> = {
  system: 'System',
  user: 'You',
  assistant: 'Assistant'
};

export function isExportFormat(value: unknown): value is ConversationExportFormat {
  return value === 'markdown' || value === 'json';
}

/** Largest absolute epoch value `new Date(...).toISOString()` accepts (ECMA-262). */
const MAX_TIME_VALUE = 8.64e15;

/**
 * Forces a value into the range `Date` can actually represent. `Number.isFinite` alone is
 * not enough: a value such as `1e16` is finite but out of range, and `toISOString()` throws
 * `RangeError` on it, which would fail an export over a single corrupt stored field.
 */
export function clampTimestamp(timestamp: unknown, fallback: number = Date.now()): number {
  const value = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : fallback;
  return Math.min(Math.max(value, -MAX_TIME_VALUE), MAX_TIME_VALUE);
}

function iso(timestamp: number): string {
  return new Date(clampTimestamp(timestamp)).toISOString();
}

/**
 * Collapses everything outside Unicode letters and digits so a value can never traverse
 * directories.
 *
 * The allow-list is `\p{L}\p{N}` rather than `[A-Za-z0-9]` (US-408): the ASCII-only rule
 * erased every character of a title such as `日本語のタイトル`, which then fell through to
 * the opaque `conversation-<id8>` fallback. Letters and digits cannot be a path separator,
 * a drive colon, a control character, a leading dot, a trailing dot/space, or a shell
 * metacharacter, so the traversal guarantee is unchanged — the class is simply wider.
 *
 * Normalisation is NFC, not NFKD: NFKD decomposes Hangul syllables into jamo and strips
 * accents down to a bare base letter, which is exactly the unreadability this fixes.
 */
function slug(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/** Bounds a stem by code point, so a slice can never split a surrogate pair. */
function clampStem(value: string, max: number): string {
  const points = [...value];
  const cut = points.length > max ? points.slice(0, max).join('') : value;
  return cut.replace(/-+$/g, '');
}

/**
 * Stems Windows resolves to a DOS device regardless of the extension that follows, so
 * `CON.md` and `NUL.json` can be neither created nor opened there (US-408). Matched
 * case-insensitively against the slugged stem, which by then holds no dot.
 */
const WINDOWS_RESERVED_STEM = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Neutralises Markdown structure a message body could otherwise forge. Without this, a user
 * message whose text begins `## Assistant` renders as — and re-imports as — a real assistant
 * turn, so the transcript stops being evidence of who said what.
 */
function escapeBody(content: string): string {
  return content.replace(/^(\s*)(#{1,6})/gm, '$1\\$2');
}

/**
 * Builds a safe default file name. Every character outside Unicode letters and digits is
 * collapsed so the suggested name can never traverse directories or smuggle a shell
 * metacharacter into the OS dialog, the stem is bounded well below any filesystem limit,
 * and a Windows reserved device stem is suffixed so the file stays openable everywhere.
 */
export function exportFileName(
  conversation: Pick<Conversation, 'title' | 'id'>,
  format: ConversationExportFormat
): string {
  const stem =
    clampStem(slug(conversation.title || ''), 60) ||
    `conversation-${clampStem(slug(conversation.id), 8)}`;
  // Suffixing (rather than renaming) keeps the title recognisable while breaking the
  // device-name match; the result can no longer be a reserved stem itself.
  const safe = WINDOWS_RESERVED_STEM.test(stem) ? `${stem}-export` : stem;
  return `${safe}.${EXPORT_FORMAT_EXTENSION[format]}`;
}

/** Human-readable transcript including the model, connection and timestamps. */
export function toMarkdown(
  conversation: Conversation,
  context: ConversationExportContext = {}
): string {
  const lines: string[] = [
    `# ${redact(conversation.title || 'Untitled conversation')}`,
    '',
    `- Conversation ID: \`${conversation.id}\``,
    `- Model: ${conversation.model ?? 'not recorded'}`,
    `- Connection: ${context.connectionLabel ?? conversation.connectionId ?? 'not recorded'}`
  ];
  if (context.agentName ?? conversation.agentId) {
    lines.push(`- Agent: ${context.agentName ?? conversation.agentId}`);
  }
  lines.push(
    `- Created: ${iso(conversation.createdAt)}`,
    `- Last updated: ${iso(conversation.updatedAt)}`,
    `- Exported: ${iso(context.exportedAt ?? Date.now())}`,
    `- Messages: ${conversation.messages.length}`,
    ''
  );

  for (const message of conversation.messages) {
    lines.push(
      `## ${ROLE_HEADING[message.role] ?? message.role}`,
      '',
      escapeBody(redact(message.content).trim()),
      ''
    );
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Machine-readable transcript. Shape is stable and additive so archives stay parseable. */
export function toJson(
  conversation: Conversation,
  context: ConversationExportContext = {}
): string {
  return `${JSON.stringify(
    {
      exportVersion: 1,
      exportedAt: iso(context.exportedAt ?? Date.now()),
      conversation: {
        id: conversation.id,
        title: redact(conversation.title),
        threadType: conversation.threadType ?? null,
        agentId: conversation.agentId ?? null,
        agentName: context.agentName ?? null,
        connectionId: conversation.connectionId,
        connectionLabel: context.connectionLabel ?? null,
        model: conversation.model,
        createdAt: iso(conversation.createdAt),
        updatedAt: iso(conversation.updatedAt),
        messages: conversation.messages.map((message, index) => ({
          seq: index,
          role: message.role,
          content: redact(message.content)
        }))
      }
    },
    null,
    2
  )}\n`;
}

export function renderExport(
  conversation: Conversation,
  format: ConversationExportFormat,
  context: ConversationExportContext = {}
): string {
  return format === 'json' ? toJson(conversation, context) : toMarkdown(conversation, context);
}

/** Resolves the display labels an export embeds, tolerating deleted agents/connections. */
export function exportContext(
  conversation: Conversation,
  connections: ConnectionConfig[],
  agents: AgentConfig[],
  exportedAt?: number
): ConversationExportContext {
  return {
    connectionLabel:
      connections.find((item) => item.id === conversation.connectionId)?.label ?? null,
    agentName: agents.find((item) => item.id === conversation.agentId)?.name ?? null,
    exportedAt
  };
}
