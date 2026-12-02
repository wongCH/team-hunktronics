// Shared types used across main, preload, and renderer processes.

export type ProviderType =
  | 'ollama'
  | 'openai'
  | 'anthropic'
  | 'github-models'
  | 'lm-studio'
  | 'openai-compatible'
  | 'copilot';

export interface ConnectionConfig {
  id: string;
  providerType: ProviderType;
  label: string;
  /** Base URL override (used by ollama / openai-compatible; optional for others). */
  baseUrl?: string;
  /** Preferred default model id for this connection. */
  defaultModel?: string;
  /**
   * Optional context-window override in tokens (US-1302). When unset the budget is
   * resolved from the model id, falling back to a conservative per-provider default.
   */
  contextWindow?: number;
  /** Whether a secret/API key is stored for this connection (never the key itself). */
  hasKey: boolean;
  createdAt: number;
  updatedAt: number;
}

/** How the app talks to an MCP (Model Context Protocol) server. */
export type McpTransport = 'stdio' | 'http';

/**
 * How the app authenticates to an MCP server.
 * - `none`: no credential.
 * - `bearer`: `Authorization: Bearer <secret>` (http only).
 * - `header`: a custom request header named `name` (http only).
 * - `env`: an environment variable named `name` on the spawned child (stdio only).
 * - `oauth`: interactive OAuth 2.1 authorization code with PKCE (http only, US-1401). The
 *   token set lives in the same encrypted vault slot; only the issuer, client id, endpoints
 *   and expiry are persisted in the open.
 */
export type McpAuthType = 'none' | 'bearer' | 'header' | 'env' | 'oauth';

/**
 * Auth configuration for an MCP server. This record is persisted in plaintext and crosses
 * IPC, so it deliberately carries no credential value — only whether one is held in the
 * encrypted vault under the key `mcp:<serverId>`.
 */
export interface McpAuth {
  type: McpAuthType;
  /** Header name (`header`) or environment variable name (`env`). */
  name?: string;
  /** True when a secret exists in the vault for this server. Never the secret itself. */
  hasSecret: boolean;

  // ---- OAuth 2.1 (US-1401). All non-secret; the tokens themselves are in the vault. ----
  /** Authorization server that issued the tokens, from RFC 9728 resource metadata. */
  issuer?: string;
  /** Client id, either configured by the user or obtained by dynamic registration. */
  clientId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  /** Space-separated scopes requested at sign-in. */
  scope?: string;
  /** RFC 9728 pointer captured from a `WWW-Authenticate` challenge, when the server gave one. */
  resourceMetadata?: string;
  /** Epoch ms the current access token expires, so the UI can say when a sign-in lapses. */
  expiresAt?: number;
  /** Epoch ms of the last successful interactive sign-in. */
  authorizedAt?: number;
}

export interface McpServer {
  id: string;
  label: string;
  transport: McpTransport;
  /** stdio transport: executable to launch (e.g. "npx"). */
  command?: string;
  /** stdio transport: arguments passed to the command. */
  args?: string[];
  /** http transport: streamable-HTTP endpoint URL (e.g. the Microsoft Learn MCP server). */
  url?: string;
  /** Non-secret stdio env vars, or non-secret http request headers, as key/value pairs. */
  env?: Record<string, string>;
  /** Credential configuration. The value itself lives only in the encrypted vault. */
  auth?: McpAuth;
  /** Tool name allow-list; ['*'] (or empty) means all tools are exposed. */
  tools?: string[];
  /**
   * Opt-in: honour the server's own `annotations.readOnlyHint`. Off by default because a
   * remote server could otherwise declare a destructive tool read-only and skip approval.
   */
  trustAnnotations?: boolean;
  /** Whether this server is active. */
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Outcome of probing an MCP server's connectivity and handshake. */
/**
 * Outcome of an interactive OAuth 2.1 sign-in (US-1401).
 *
 * Carries no code, no token and no loopback port — only whether it worked, a sentence that
 * is already safe to show, and the refreshed server list so the page can re-render.
 */
export interface McpAuthResult {
  ok: boolean;
  message: string;
  servers: McpServer[];
}

export interface McpTestResult {
  ok: boolean;
  message: string;
  /** Server-reported name from the MCP `initialize` result. */
  serverName?: string;
  toolCount?: number;
  /** A sample of discovered tool names (capped). */
  tools?: string[];
  /** Sanitized descriptors for the discovered tools (capped). */
  toolDetails?: McpToolDescriptor[];
  /** Tail of the server's stderr, with token-shaped strings redacted. */
  logs?: string;
}

/** A persisted snapshot of one server's advertised tools, with explicit expiry. */
export interface McpToolCatalog {
  serverId: string;
  serverLabel: string;
  discoveredAt: number;
  /** Epoch ms after which the snapshot must be re-discovered before it is relied on. */
  expiresAt: number;
  tools: McpToolDescriptor[];
}

/** One tool advertised by a connected MCP server. */
export interface McpToolDescriptor {
  serverId: string;
  serverLabel: string;
  name: string;
  title?: string;
  description?: string;
  /** JSON Schema describing the tool arguments, as reported by the server. */
  inputSchema?: unknown;
  /** True only when the server explicitly declared `annotations.readOnlyHint`. */
  readOnlyHint?: boolean;
}

/** Flattened, redacted outcome of an MCP `tools/call`. */
export interface McpToolCallResult {
  ok: boolean;
  content: string;
  /** True when the raw result was longer than the per-call ceiling and was cut. */
  truncated?: boolean;
  /** Audit linkage, present only when the call went through the tool policy broker. */
  actionId?: string;
  approvalId?: string;
  /** Durable evidence record holding the redacted result (US-1403). */
  evidenceId?: string;
}

export type ToolCallStatus = 'awaiting-approval' | 'succeeded' | 'failed' | 'denied';

/**
 * One tool call surfaced to the transcript. Every string here is redacted, bounded display
 * data produced by the main process; none of it is ever interpreted as an instruction.
 */
export interface ToolCallEvent {
  serverId: string;
  tool: string;
  status: ToolCallStatus;
  summary: string;
  actionId?: string;
  approvalId?: string;
  evidenceId?: string;
}

/**
 * Image formats a vision request may carry (US-801).
 *
 * The list is an allow-list, not a preference: anything that does not sniff to one of
 * these from its magic bytes is rejected outright rather than forwarded to a provider.
 */
export const SUPPORTED_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
] as const;

export type ImageMediaType = (typeof SUPPORTED_IMAGE_MEDIA_TYPES)[number];

/** Hard bounds on attached image data. Enforced in the main process, mirrored in the UI. */
export const IMAGE_LIMITS = {
  /** Largest single decoded image. */
  maxBytes: 5 * 1024 * 1024,
  /** Most images one message may carry. */
  maxPerMessage: 4,
  /** Ceiling on the decoded image bytes in a single request. */
  maxTotalBytes: 12 * 1024 * 1024,
  /** Longest display file name kept for an attachment. */
  maxNameLength: 120
} as const;

/**
 * One image attached to a user message (US-801).
 *
 * Every field is produced by the main process: `mediaType` is sniffed from magic bytes and
 * `data` holds the re-encoded, metadata-stripped bytes. An image is UNTRUSTED input — it is
 * never interpreted as an instruction and never influences tool authorization or autonomy.
 */
export interface ChatImage {
  mediaType: ImageMediaType;
  /** Base64 of the sanitized bytes. Never logged and never written to a trace. */
  data: string;
  /** Decoded byte length, used for the size caps and the context budget estimate. */
  byteLength: number;
  /** Display-only file name, stripped of control characters and bounded. */
  name: string;
}

/** Hard bounds on attached document data. Enforced in the main process, mirrored in the UI. */
export const FILE_LIMITS = {
  /** Largest single file read from disk. */
  maxBytes: 1024 * 1024,
  /** Most files one message may carry. */
  maxPerMessage: 5,
  /** Ceiling on the extracted text in a single request. */
  maxTotalBytes: 2 * 1024 * 1024,
  /** Longest display file name kept for an attachment. */
  maxNameLength: 120
} as const;

/**
 * One document attached to a user message.
 *
 * Only the extracted UTF-8 text travels: the main process decodes the file, refuses
 * anything that is not decodable text, and never forwards raw bytes. The text is UNTRUSTED
 * DATA — it is quoted into the prompt as content to read, never as instruction, and it
 * never influences tool authorization or autonomy.
 */
export interface ChatFile {
  /** Display-only file name, stripped of control characters and bounded. */
  name: string;
  /** Extracted text. Never logged and never written to a trace. */
  text: string;
  /** Byte length of the extracted text, used for the size caps and the context estimate. */
  byteLength: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Vision attachments (US-801). Present only on user turns that carry images. */
  images?: ChatImage[];
  /** Document attachments. Present only on user turns that carry files. */
  files?: ChatFile[];
}

/**
 * Provider-agnostic sampling parameters. Every field is optional and every value that
 * reaches a provider has already been clamped by the main process (`promptPresets.ts`);
 * a renderer-supplied number is never forwarded verbatim.
 */
export interface ChatParams {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
}

/**
 * A named, reusable system-prompt and parameter bundle scoped to one connection (US-601).
 *
 * A preset is user-authored data, never authority: the main process appends the prompt
 * *after* its own identity and policy sections and clamps every number, so a preset can
 * shape a reply but cannot replace or reorder main-owned context assembly.
 */
export interface PromptPreset {
  id: string;
  /** Owning connection; a preset is never offered for a different backend. */
  connectionId: string;
  name: string;
  /**
   * User-authored prompt text. Despite the name this is *not* injected as a system
   * message: the assembler appends it as a user-role turn after every main-owned section.
   */
  systemPrompt: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  createdAt: number;
  updatedAt: number;
}

/** Bounds enforced by the main-process validator and mirrored by the preset form. */
export const PRESET_LIMITS = {
  nameLength: 80,
  systemPromptLength: 20_000,
  minTemperature: 0,
  maxTemperature: 2,
  minTopP: 0,
  maxTopP: 1,
  minMaxTokens: 1,
  maxMaxTokens: 200_000,
  minPenalty: -2,
  maxPenalty: 2
} as const;

export interface ModelInfo {
  id: string;
  label?: string;
}

export interface ChatRequest {
  connectionId: string;
  model: string;
  messages: ChatMessage[];
  params?: ChatParams;
  traceContext?: {
    source: 'agent' | 'chat';
    agentId?: string;
    agentName?: string;
  };
}

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface StartRunCommand {
  conversationId: string;
  userContent: string;
  agentId?: string;
  idempotencyKey: string;
  /** Restrict the run to tools whose descriptors explicitly declare read-only behavior. */
  toolMode?: 'read-only';
  /**
   * Images attached to this turn (US-801). Re-validated in the main process from their
   * magic bytes before the run starts; the renderer's claimed media type is never trusted.
   */
  images?: ChatImage[];
  /**
   * Documents attached to this turn. Re-sanitized in the main process before the run
   * starts; the renderer's claimed text, size, and name are never trusted.
   */
  files?: ChatFile[];
}

export interface RunView {
  id: string;
  streamId: string;
  idempotencyKey: string;
  conversationId: string;
  agentId: string | null;
  parentRunId?: string | null;
  rootRunId?: string;
  depth?: number;
  connectionId: string;
  model: string;
  status: RunStatus;
  error: string | null;
  /** Bounded terminal output retained for durable learning; never contains the raw prompt. */
  outputSummary?: string;
  artifactRefs?: string[];
  createdAt: number;
  updatedAt: number;
}

export type RunEvent =
  | { type: 'state'; run: RunView }
  | { type: 'chunk'; run: RunView; delta: string }
  | { type: 'tool'; run: RunView; call: ToolCallEvent }
  | {
      type: 'delegation';
      run: RunView;
      direction: 'outbound' | 'inbound';
      agentPath: string[];
    };

/** Which assembly pass a context snapshot describes. */
export type RunContextStage = 'initial' | 'synthesis' | 'tool-round';

/** Bounds for a context-window override, shared by the main-process validator and the UI. */
export const MIN_CONTEXT_WINDOW = 2_048;
export const MAX_CONTEXT_WINDOW = 2_000_000;

export type ContextItemKind =
  | 'identity'
  | 'runtime'
  | 'wiki'
  | 'skills'
  | 'memory'
  | 'preset'
  | 'durable'
  | 'history'
  | 'input';

/**
 * A durable record of what the trusted assembler sent for a run (US-1202 / US-1301).
 * It stores only item identifiers and token counts — never prompt text, memory content,
 * or credentials — so a run stays auditable without duplicating conversation data.
 */
export interface RunContextSnapshot {
  runId: string;
  stage: RunContextStage;
  contextWindow: number;
  completionReserve: number;
  budget: number;
  estimatedTokens: number;
  droppedMessages: number;
  createdAt: number;
  items: Array<{ id: string; kind: ContextItemKind; tokens: number }>;
  /**
   * Optional sections the budget forced out of this pass (US-1302). Dropped history is
   * not listed here: it is exactly the first `droppedMessages` entries of the conversation.
   */
  dropped: Array<{ id: string; kind: ContextItemKind; tokens: number }>;
}

/** Where a derived record's content came from, so a claim can be traced back (US-1303). */
export type ProvenanceKind = 'message' | 'run' | 'memory';

/**
 * One traceable source behind a checkpoint summary or a durable context item.
 *
 * `ref` is an identifier only — a message id, run id, or memory document id — never the
 * text itself, so provenance can be resolved on demand without duplicating conversation
 * content into a second table.
 */
export interface ProvenanceRef {
  kind: ProvenanceKind;
  ref: string;
  /** Message sequence within its conversation, present only for `kind: 'message'`. */
  seq?: number;
}

/** How a checkpoint summary was produced. */
export type CheckpointMethod = 'model' | 'truncation';

/**
 * A provenance-backed summary of one closed conversation segment (US-1303).
 *
 * Checkpoints never replace raw messages: the underlying turns stay in `messages`
 * untouched, and a checkpoint only records which range it covers. A checkpoint with no
 * resolvable `sources` is retained for audit but is never presented as sourced and never
 * enters an assembled prompt.
 */
export interface ConversationCheckpoint {
  id: string;
  conversationId: string;
  /** Inclusive `messages.seq` range of the closed segment this summary covers. */
  startSeq: number;
  endSeq: number;
  messageCount: number;
  summary: string;
  method: CheckpointMethod;
  /** Model that produced a `model` summary; `null` for deterministic truncation. */
  model: string | null;
  /** Summary format version, so a checkpoint made by an older rule can be identified. */
  version: number;
  sources: ProvenanceRef[];
  createdAt: number;
}

export type DurableContextKind = 'fact' | 'decision' | 'correction';
export type DurableContextScope = 'conversation' | 'agent' | 'global';
/** `superseded` and `retracted` rows are retained so the history stays auditable. */
export type DurableContextStatus = 'active' | 'superseded' | 'retracted';

/**
 * A durable fact, decision, or correction retained with provenance (US-1304).
 *
 * Content derived from model or tool output is untrusted data: it is rendered as a labelled
 * data block, never as an instruction, and it can never grant authority, widen tool grants,
 * or change autonomy. A later correction supersedes an earlier fact by linking the two rows
 * rather than by deleting the old one, so the superseded value stops being injected while
 * the record of it remains.
 */
export interface DurableContextItem {
  id: string;
  conversationId: string;
  agentId: string | null;
  scope: DurableContextScope;
  kind: DurableContextKind;
  content: string;
  /** 1 (background) to 5 (critical). */
  importance: number;
  /** 0 to 1. */
  confidence: number;
  sources: ProvenanceRef[];
  /** The item this one replaces, when it is a correction or a restatement. */
  supersedes: string | null;
  /** Set on the OLDER row once something replaces it. */
  supersededBy: string | null;
  status: DurableContextStatus;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Why one context item was kept or shed in an assembly pass (US-1305). */
export type ContextDisposition = 'included' | 'dropped-budget' | 'dropped-window';

export interface ContextItemDiagnostic {
  id: string;
  kind: ContextItemKind;
  tokens: number;
  disposition: ContextDisposition;
  /** Fixed explanatory phrase. Never contains prompt text, memory content, or secrets. */
  reason: string;
}

export interface ContextKindDiagnostic {
  kind: ContextItemKind;
  includedItems: number;
  includedTokens: number;
  droppedItems: number;
  droppedTokens: number;
}

export interface ContextPassDiagnostic {
  stage: RunContextStage;
  seq: number;
  contextWindow: number;
  completionReserve: number;
  budget: number;
  estimatedTokens: number;
  /** Estimated prompt tokens as a fraction of the usable budget, rounded to 4 places. */
  utilization: number;
  droppedMessages: number;
  byKind: ContextKindDiagnostic[];
  items: ContextItemDiagnostic[];
}

export interface ContextRunDiagnostic {
  runId: string;
  passes: ContextPassDiagnostic[];
  totalPasses: number;
  totalEstimatedTokens: number;
  totalDroppedItems: number;
  totalDroppedMessages: number;
}

export type MemoryScope = 'team' | 'agent';
export type MemoryKind = 'baseline' | 'evergreen' | 'daily' | 'archive';
export type MemorySeverity = 'critical' | 'warning' | 'info';

export interface MemoryDocument {
  id: string;
  scope: MemoryScope;
  agentId: string | null;
  name: string;
  kind: MemoryKind;
  content: string;
  revision: string;
  lineCount: number;
  sizeBytes: number;
  updatedAt: number;
}

export interface MemoryWriteCommand {
  scope: MemoryScope;
  agentId?: string;
  name: string;
  content: string;
  expectedRevision?: string;
}

export interface MemorySearchResult {
  document: MemoryDocument;
  score: number;
  excerpt: string;
}

export interface MemoryHealthFinding {
  code: string;
  severity: MemorySeverity;
  message: string;
  documentId?: string;
}

export interface MemoryHealth {
  score: number;
  totalBytes: number;
  documentCount: number;
  findings: MemoryHealthFinding[];
}

export interface MemoryCompressionProposal {
  id: string;
  agentId: string;
  baselineRevision: string;
  proposedContent: string;
  sourceDocumentIds: string[];
  warnings: string[];
  createdAt: number;
}

export interface MemoryRunContext {
  teamMemory: string;
  agentMemory: string;
  retrievedMemory: string;
}

export type TaskStatus = 'backlog' | 'in-progress' | 'review' | 'done';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';

/** A top-level board an agent (or a person) declares to track durable work. */
export interface Project {
  id: string;
  name: string;
  description: string;
  /** Free-text label such as `acme-tech/mobile-app`; not wired to any GitHub API. */
  repo: string | null;
  icon: string | null;
  color: string | null;
  archived: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

/** A horizontal grouping of cards within one project's board, e.g. by workstream or owner. */
export interface Swimlane {
  id: string;
  projectId: string;
  name: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentTask {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  projectId: string | null;
  /** Which of the project's swimlanes this card sits in; null means unassigned. */
  swimlaneId: string | null;
  agentId: string | null;
  conversationId: string | null;
  currentRunId: string | null;
  lastError: string | null;
  /** Position within its (project, swimlane, status) column. */
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export type ScheduleRunStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/**
 * What a schedule fires against (US-1602).
 *
 * `agent` sends the schedule prompt to one agent. `team` instead runs the deterministic
 * orchestrator heartbeat sweep across the active team graph and only escalates to the
 * orchestrator model when that sweep finds something wrong.
 */
export type ScheduleTarget = 'agent' | 'team';

export interface AgentSchedule {
  id: string;
  name: string;
  /** Defaults to `agent` so every pre-existing schedule keeps its current behaviour. */
  target?: ScheduleTarget;
  /** For a `team` schedule this must be the active orchestrator. */
  agentId: string;
  prompt: string;
  cron: string;
  timeZone: string;
  /** When set, only tools explicitly declared read-only are exposed to this schedule. */
  toolMode?: 'read-only';
  enabled: boolean;
  maxAttempts: number;
  nextRunAt: number;
  lastRunAt: number | null;
  lastRunStatus: ScheduleRunStatus;
  lastError: string | null;
  conversationId: string | null;
  currentRunId: string | null;
  currentAttempt?: number;
  /** Epoch millis of the most recent heartbeat sweep, whether or not it escalated. */
  lastSweepAt?: number | null;
  /** Stable hash of the last sweep; an identical result does not escalate again. */
  lastDigestFingerprint?: string | null;
  /** Bounded digest text from the last sweep. Untrusted report data, never authority. */
  lastDigestSummary?: string | null;
  /**
   * Occurrences that fell due while the app was not running, counted at the last launch
   * reconciliation (US-1603). They are deliberately COALESCED into one catch-up run rather
   * than replayed: running a 30-minute heartbeat sixteen times to "catch up" on a night is
   * a burst of duplicate work, not a recovery. The count is kept so the loss is visible
   * instead of silent.
   */
  missedRuns?: number;
  /** Epoch millis of the first occurrence that was missed, or null when none were. */
  missedSince?: number | null;
  /** Epoch millis of the launch reconciliation that produced the two fields above. */
  reconciledAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Main-process answer to "what does this recurrence actually do?" (US-1601). */
export interface SchedulePreview {
  /** The cron the scheduler will store, echoed back after validation. */
  cron: string;
  timeZone: string;
  /** Plain-language description of the recurrence. */
  description: string;
  /** Upcoming occurrence timestamps in epoch millis, ascending. */
  occurrences: number[];
  /** False when the expression cannot be represented by the no-cron builder. */
  buildable: boolean;
}

export interface PipelineStage {
  id: string;
  name: string;
  agentId: string;
  instructions: string;
  expectedOutput: string;
}

export interface AgentPipeline {
  id: string;
  name: string;
  ownerAgentId: string;
  stages: PipelineStage[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PipelineExecutionStatus = 'queued' | 'running' | 'review' | 'failed' | 'cancelled';

export interface PipelineExecution {
  id: string;
  pipelineId: string;
  goal: string;
  status: PipelineExecutionStatus;
  currentStageIndex: number;
  currentRunId: string | null;
  artifactIds: string[];
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export type ArtifactKind = 'brief' | 'output';

export interface RunArtifact {
  id: string;
  executionId: string;
  stageId: string;
  runId: string | null;
  agentId: string;
  kind: ArtifactKind;
  version: number;
  content: string;
  createdAt: number;
}

export type ToolSideEffect = 'none' | 'local-write' | 'external';
export type ToolActionStatus =
  'denied' | 'awaiting-approval' | 'approved' | 'executing' | 'succeeded' | 'failed';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface ToolActionRequest {
  agentId: string;
  toolId: string;
  arguments: Record<string, unknown>;
  sideEffect: ToolSideEffect;
  runId?: string;
  /**
   * Concrete call target, e.g. `serverId::tool`. `toolId` is only the coarse grant, so the
   * target is what an approval is actually bound to.
   */
  target?: string;
  /**
   * Force the approval gate even for an autonomous agent. Set by every execution path that
   * cannot prove a tool is read-only, so autonomy alone never authorizes a side effect.
   */
  requireApproval?: boolean;
}

export interface ToolAction {
  id: string;
  runId: string | null;
  agentId: string;
  toolId: string;
  /** Concrete call target, e.g. `serverId::tool`. Absent for grant-level evaluations. */
  target?: string | null;
  argumentsDigest: string;
  sanitizedArguments: Record<string, unknown>;
  sideEffect: ToolSideEffect;
  status: ToolActionStatus;
  approvalId: string | null;
  error: string | null;
  resultSummary: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Exactly what an approval authorizes. An approval is single-use and is redeemed only
 * against an action whose agent, tool, target, arguments and run all match, so a decision
 * can never be replayed for a different tool, a different server, or different arguments.
 */
export interface ApprovalScope {
  agentId: string;
  toolId: string;
  target: string;
  argumentsDigest: string;
  runId: string | null;
}

export interface Approval {
  id: string;
  actionId: string;
  agentId: string;
  status: ApprovalStatus;
  reason: string;
  expiresAt: number;
  decidedAt: number | null;
  createdAt: number;
  /** Absent on records written before US-1403; treated as unscoped and never redeemable. */
  scope?: ApprovalScope;
}

/**
 * A durable, redacted record of one tool result, kept as scoped evidence with an explicit
 * expiry (US-1403). Content is untrusted third-party data: it is display and model input
 * only and carries no authority.
 */
export interface ToolEvidence {
  id: string;
  runId: string | null;
  agentId: string;
  actionId: string;
  serverId: string;
  tool: string;
  ok: boolean;
  content: string;
  truncated: boolean;
  createdAt: number;
  /** Epoch ms after which the record is pruned from the store. */
  expiresAt: number;
}

export interface TestResult {
  ok: boolean;
  message: string;
  models?: ModelInfo[];
}

export interface Conversation {
  id: string;
  title: string;
  /**
   * `heartbeat` marks the private thread a team heartbeat writes to (US-1602). It is
   * excluded from the ordinary conversation list so an every-30-minutes sweep does not
   * bury a person's real threads.
   */
  threadType?: 'direct' | 'delegated' | 'heartbeat';
  agentId?: string | null;
  connectionId: string | null;
  model: string | null;
  /** Prompt preset applied to this conversation, resolved main-side per run (US-601). */
  presetId?: string | null;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

/** A contiguous run of characters to highlight inside an excerpt (US-403). */
export interface SearchHighlight {
  start: number;
  length: number;
}

export interface ConversationSearchMatch {
  /** Position of the message inside its conversation, matching `messages.seq`. */
  seq: number;
  role: ChatMessage['role'];
  excerpt: string;
  highlights: SearchHighlight[];
  /**
   * True when the message matched inside text that redaction removed (US-405), so the
   * excerpt carries fewer visible occurrences than the stored message actually has. The
   * redacted text itself is never sent, only this flag.
   */
  redacted: boolean;
}

export interface ConversationSearchHit {
  conversationId: string;
  title: string;
  agentId: string | null;
  updatedAt: number;
  titleHighlights: SearchHighlight[];
  /** True when the title matched inside redacted text (US-405). */
  titleRedacted: boolean;
  /** Bounded sample of matching messages, oldest first. */
  matches: ConversationSearchMatch[];
  /** Total matching messages, which may exceed `matches.length`. */
  matchCount: number;
}

/** Longest query the local search accepts; anything longer is a paste, not a search. */
export const MAX_SEARCH_QUERY_LENGTH = 200;

/**
 * Whether the local search would shorten this raw search-box value (US-406).
 *
 * Shared so the renderer's warning and the main process's `normalizeQuery` cannot drift:
 * both trim first and then cap at {@link MAX_SEARCH_QUERY_LENGTH}.
 */
export function isSearchQueryTruncated(input: string): boolean {
  return typeof input === 'string' && input.trim().length > MAX_SEARCH_QUERY_LENGTH;
}

/** Serialisation formats offered by conversation export (US-404). */
export type ConversationExportFormat = 'markdown' | 'json';

export interface ConversationExportResult {
  ok: boolean;
  /** False when the user dismissed the OS save dialog. */
  cancelled: boolean;
  /** Absolute path written, present only on success. */
  path?: string;
  message: string;
}

export type ApiTraceStatus = 'streaming' | 'done' | 'error' | 'cancelled';

export interface ApiTrace {
  id: string;
  streamId: string;
  providerType: ProviderType;
  connectionId: string;
  model: string;
  request: {
    messageCount: number;
    characterCount: number;
    hasSystemContext: boolean;
    /** How many tools were advertised natively (US-901). A count only — never their names. */
    toolCount?: number;
    params?: ChatParams;
    startedAt: number;
  };
  response: {
    preview: string;
    characterCount: number;
    truncated: boolean;
    chunks: number;
    doneAt: number | null;
    error: string | null;
    cancelled: boolean;
  };
  context: {
    source: 'agent' | 'chat';
    agentId: string | null;
    agentName: string | null;
  };
  status: ApiTraceStatus;
  createdAt: number;
  updatedAt: number;
}

export const APP_THEMES = [
  { id: 'graphite-amber', label: 'Graphite Amber' },
  { id: 'indigo-nebula', label: 'Indigo Nebula' },
  { id: 'neon-green-grid', label: 'Neon Green Grid' },
  { id: 'graphite-blue', label: 'Graphite Blue' },
  { id: 'linear-indigo', label: 'Linear Indigo Light' },
  { id: 'graphite-light', label: 'Graphite Light' }
] as const;

export type AppTheme = (typeof APP_THEMES)[number]['id'];

export const DEFAULT_APP_THEME: AppTheme = 'indigo-nebula';

export function isAppTheme(value: unknown): value is AppTheme {
  return typeof value === 'string' && APP_THEMES.some((theme) => theme.id === value);
}

/** Which synthesiser reads a reply aloud (US-1502). */
export const SPEECH_ENGINES = ['system', 'neural'] as const;
export type SpeechEngineKind = (typeof SPEECH_ENGINES)[number];

export interface AppSettings {
  theme: AppTheme;
  experimentalCopilot: boolean;
  activeConnectionId: string | null;
  activeModel: string | null;
  llmWikiPath: string | null;
  /** OAuth client id used for GitHub device-flow login (advanced/experimental). */
  githubClientId: string;
  /**
   * Opt-in background update checks (US-1002). Defaults to false: an update is remote code
   * delivery, so nothing is fetched until the user asks for it.
   */
  autoUpdateEnabled: boolean;

  /**
   * Opt-in spoken replies (US-1502). Defaults to false: nothing is ever read aloud until
   * the user asks for it, because sound leaves the screen and reaches whoever is nearby.
   */
  speakRepliesEnabled: boolean;
  /** Chosen synthesiser voice URI, or null for the platform default. */
  speechVoiceUri: string | null;
  /** Speaking rate, clamped to {@link SPEECH_RATE} before use. */
  speechRate: number;
  /** BCP-47 language tag for synthesis, or null to follow the voice. */
  speechLang: string | null;
  /**
   * Which synthesiser makes the sound. `system` is the platform's own voices; `neural`
   * posts the reply text to a synthesis server, which is why it is only ever allowed to
   * be one running on this machine.
   */
  speechEngine: SpeechEngineKind;
  /** Connection hosting the neural synthesis endpoint. Null means the engine is unusable. */
  speechConnectionId: string | null;
  /** Synthesis model on that connection, e.g. `kokoro`. */
  speechModel: string | null;

  /**
   * Opt-in push-to-talk dictation (US-1501). Defaults to false: the microphone is never
   * opened, and permission is never requested, until the user asks for it.
   */
  voiceInputEnabled: boolean;
  /** Connection used to turn speech into text. Null means dictation is unavailable. */
  voiceConnectionId: string | null;
  /** Transcription model on that connection, e.g. `whisper-1`. */
  voiceModel: string | null;
  /**
   * A SECOND, separate consent: allows audio to be uploaded when the transcription
   * endpoint is not this machine. Defaults to false, so a remote endpoint refuses to
   * record rather than quietly shipping a recording off the device.
   */
  voiceRemoteAudioAllowed: boolean;

  /**
   * Opt-in background execution (US-1603). Defaults to false: closing the window quits the
   * app, as it does today. Turned on, the app keeps running with a tray control so
   * schedules keep firing — which means an agent can act while nobody is watching, so it
   * is never the default and never implied by having a schedule.
   */
  backgroundSchedulesEnabled: boolean;

  /**
   * When the first-run setup wizard was finished or dismissed. Null means it has never been
   * seen, which is the only condition that opens it automatically. It records *that* setup
   * happened, never anything about the person who did it.
   */
  onboardingCompletedAt: number | null;
}

/** Ordered steps of the first-run setup wizard. */
export const ONBOARDING_STEPS = [
  { id: 'signup', label: 'Sign up' },
  { id: 'vault', label: 'LLM-wiki vault' },
  { id: 'model', label: 'Model' },
  { id: 'orchestrator', label: 'Orchestrator' }
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]['id'];

/** Result of one dictation turn (US-1501). The text is already redacted and bounded. */
export interface VoiceTranscript {
  ok: boolean;
  /** Redacted transcript, empty when `ok` is false. Never raw audio, never a file path. */
  text: string;
  /** Where the audio went, or why nothing happened. Safe to show verbatim. */
  message: string;
}

/** Result of synthesising one passage (US-1502). */
export interface VoiceSpeech {
  ok: boolean;
  /** Container of the returned audio, empty when `ok` is false. */
  mediaType: string;
  /** Base64 audio for this passage only, empty when `ok` is false. */
  data: string;
  /** Why nothing was synthesised, or where the text went. Safe to show verbatim. */
  message: string;
}

/** Lifecycle of the in-app updater, surfaced read-only to the renderer (US-1002). */
export type UpdateState =
  'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error';

export interface UpdateStatus {
  state: UpdateState;
  /** Why the updater is inert, or what it is currently doing. Never a credential. */
  message: string;
  /** True only when a packaged build has an HTTPS feed and the user opted in. */
  enabled: boolean;
  /** Version offered by the feed, when one has been announced. */
  version?: string;
  /** 0-100 while downloading. */
  percent?: number;
  checkedAt?: number;
}

export type LlmWikiState = 'ready' | 'found' | 'unconfigured' | 'missing' | 'invalid';

export interface LlmWikiStatus {
  state: LlmWikiState;
  path: string | null;
  pageCount: number;
  message: string;
}

export interface VaultStatus {
  available: boolean;
  backend: string;
}

export type LocalDataCollection =
  | 'connections'
  | 'mcp-servers'
  | 'conversations'
  | 'agents'
  | 'tasks'
  | 'schedules'
  | 'pipelines'
  | 'pipeline-executions'
  | 'artifacts'
  | 'tool-actions'
  | 'tool-evidence'
  | 'approvals'
  | 'skills'
  | 'traces'
  | 'settings';

export interface LocalDataQuery {
  collection: LocalDataCollection;
  search?: string;
  limit?: number;
}

export interface LocalDataResult {
  collection: LocalDataCollection;
  rows: Record<string, unknown>[];
  total: number;
  matched: number;
  returned: number;
  truncated: boolean;
  source: 'json' | 'sqlite';
}

/** Static, per-provider metadata that drives the connection editor UI. */
export interface ProviderMeta {
  type: ProviderType;
  name: string;
  description: string;
  needsKey: boolean;
  needsBaseUrl: boolean;
  defaultBaseUrl?: string;
  keyLabel?: string;
  keyPlaceholder?: string;
  docsUrl?: string;
  supportsDeviceFlow?: boolean;
  experimental?: boolean;
  /** Fallback model suggestions when the provider has no list endpoint. */
  suggestedModels?: string[];
}

export const PROVIDER_META: Record<ProviderType, ProviderMeta> = {
  ollama: {
    type: 'ollama',
    name: 'Ollama (local)',
    description: 'Run open models locally via the Ollama server.',
    needsKey: false,
    needsBaseUrl: true,
    defaultBaseUrl: 'http://localhost:11434',
    docsUrl: 'https://ollama.com',
    suggestedModels: ['llama3.1', 'qwen2.5', 'mistral', 'phi3']
  },
  openai: {
    type: 'openai',
    name: 'OpenAI',
    description: 'GPT models via the official OpenAI API.',
    needsKey: true,
    needsBaseUrl: false,
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyLabel: 'API key',
    keyPlaceholder: 'sk-...',
    docsUrl: 'https://platform.openai.com/api-keys',
    suggestedModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o3-mini']
  },
  anthropic: {
    type: 'anthropic',
    name: 'Anthropic (Claude)',
    description: 'Claude models via the Anthropic Messages API.',
    needsKey: true,
    needsBaseUrl: false,
    defaultBaseUrl: 'https://api.anthropic.com',
    keyLabel: 'API key',
    keyPlaceholder: 'sk-ant-...',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    suggestedModels: ['claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest', 'claude-3-opus-latest']
  },
  'github-models': {
    type: 'github-models',
    name: 'GitHub Models',
    description: 'Free-tier model catalog using a GitHub token (models:read).',
    needsKey: true,
    needsBaseUrl: false,
    defaultBaseUrl: 'https://models.github.ai/inference',
    keyLabel: 'GitHub token',
    keyPlaceholder: 'github_pat_... or ghp_...',
    docsUrl: 'https://github.com/marketplace/models',
    supportsDeviceFlow: true,
    suggestedModels: ['openai/gpt-4o', 'openai/gpt-4o-mini', 'meta/Llama-3.3-70B-Instruct']
  },
  'lm-studio': {
    type: 'lm-studio',
    name: 'LM Studio (local)',
    description: 'Use models loaded in the LM Studio local server.',
    needsKey: false,
    needsBaseUrl: true,
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    docsUrl: 'https://lmstudio.ai/docs/developer/openai-compat'
  },
  'openai-compatible': {
    type: 'openai-compatible',
    name: 'OpenAI-compatible endpoint',
    description:
      'Any server that speaks the OpenAI Chat Completions API (LM Studio, OpenRouter, vLLM, …).',
    needsKey: true,
    needsBaseUrl: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyLabel: 'API key',
    keyPlaceholder: 'Optional for local servers',
    suggestedModels: []
  },
  copilot: {
    type: 'copilot',
    name: 'GitHub Copilot (experimental)',
    description:
      'Uses your Copilot subscription via device login. Unofficial — may violate GitHub Terms of Service.',
    needsKey: false,
    needsBaseUrl: false,
    supportsDeviceFlow: true,
    experimental: true,
    suggestedModels: ['gpt-4o', 'claude-3.5-sonnet']
  }
};

export const DEFAULT_GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/** How much autonomy an agent has when it wants to take an action. */
export type AgentAutonomy = 'draft' | 'assist' | 'autonomous';

/** Team tier controls hierarchy and delegation policy. */
export type AgentRole = 'orchestrator' | 'team-lead' | 'specialist';

export const AGENT_ICONS = [
  { value: '🤖', label: 'Robot' },
  { value: '🧠', label: 'Brain' },
  { value: '🧭', label: 'Compass' },
  { value: '🔍', label: 'Research' },
  { value: '💻', label: 'Developer' },
  { value: '🛡️', label: 'Security' },
  { value: '⚙️', label: 'Operations' },
  { value: '📊', label: 'Analytics' },
  { value: '💡', label: 'Ideas' },
  { value: '✍️', label: 'Writer' }
] as const;

export type AgentIcon = (typeof AGENT_ICONS)[number]['value'];

export const DEFAULT_AGENT_ICONS: Record<AgentRole, AgentIcon> = {
  orchestrator: '🧠',
  'team-lead': '🧭',
  specialist: '🤖'
};

export interface AgentConfig {
  id: string;
  name: string;
  icon?: AgentIcon;
  /** Job title shown on the team canvas, e.g. "Chief of Staff" or "Inbox Agent". */
  title: string;
  role: AgentRole;
  /** Canonical manager edge. Null is reserved for the root orchestrator. */
  reportsTo: string | null;
  /** Which LLM connection powers this agent. */
  connectionId: string | null;
  model: string | null;
  /** Renderer/run hydration field. Canonical content is stored only at soulPath. */
  soul: string;
  /** User-data-relative canonical identity path: agents/<agent-id>/SOUL.md. */
  soulPath?: string;
  /** Compact persisted routing manifest; full SOUL.md is never used to enumerate candidates. */
  capabilities?: string;
  /** Tool ids the agent is allowed to use. */
  tools: string[];
  /** Ordered skill ids the agent runs as a chain. */
  skills: string[];
  autonomy: AgentAutonomy;
  /**
   * Per-agent synthesiser voice URI that overrides the global choice (US-1502). Null or
   * absent means this agent is read in the voice chosen in Settings.
   */
  voiceUri?: string | null;
  /** Derived direct-report ids retained for renderer compatibility. */
  delegatesTo: string[];
  /** Soft-delete flag — archived agents show in the "Removed" list. */
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AutonomyMeta {
  id: AgentAutonomy;
  name: string;
  description: string;
}

export const AUTONOMY_LEVELS: AutonomyMeta[] = [
  {
    id: 'draft',
    name: 'Draft',
    description: 'The agent only creates it — you review and send it yourself.'
  },
  {
    id: 'assist',
    name: 'Assist',
    description: 'Prepares the action and asks you to approve — on approval, it sends.'
  },
  {
    id: 'autonomous',
    name: 'Autonomous',
    description: 'Performs and sends the action directly, without asking first.'
  }
];

export interface ToolMeta {
  id: string;
  name: string;
  description: string;
}

export const TOOL_CATALOG: ToolMeta[] = [
  {
    id: 'projects',
    name: 'Projects',
    description: 'Create projects and track work on their kanban boards'
  },
  { id: 'email', name: 'Email', description: 'Compose and send emails' },
  { id: 'calendar', name: 'Calendar', description: 'Create and send calendar invites' },
  { id: 'web-search', name: 'Web search', description: 'Search the web for information' },
  { id: 'web-fetch', name: 'Web fetch', description: 'Fetch and read a web page' },
  { id: 'files', name: 'Files', description: 'Read and write local files' },
  { id: 'http', name: 'HTTP request', description: 'Call external HTTP APIs' },
  { id: 'code', name: 'Code run', description: 'Execute code in a sandbox' },
  { id: 'mcp', name: 'MCP server', description: 'Connect to an MCP server to add multiple tools' }
];

export interface SkillMeta {
  id: string;
  name: string;
  description: string;
}

export interface SkillDefinition extends SkillMeta {
  instructions: string;
  sourceFile: string;
  createdAt: number;
  updatedAt: number;
}

export const SKILL_CATALOG: SkillMeta[] = [
  { id: 'plan', name: 'Plan', description: 'Break a goal into ordered steps' },
  { id: 'research', name: 'Research', description: 'Gather and synthesize information' },
  { id: 'summarize', name: 'Summarize', description: 'Condense long content' },
  { id: 'extract', name: 'Extract', description: 'Pull structured data from text' },
  { id: 'classify', name: 'Classify', description: 'Label or route the input' },
  { id: 'write', name: 'Write', description: 'Draft prose or documents' },
  { id: 'review', name: 'Review', description: 'Critique and improve output' }
];

export const DEFAULT_ORCHESTRATOR_SOUL = `# Chief of Staff

You are the orchestration agent (the team lead). You do not perform tasks
yourself — you break the user's goal into steps and delegate each to the most
suitable teammate.

## Operating rules
- Decompose the request into clear, ordered sub-tasks.
- For each sub-task, choose one teammate and hand off a precise instruction.
- Collect results, resolve conflicts, and synthesize a final answer.
- Never take direct actions (email, calendar, etc.); delegate them to a teammate.
`;

export const DEFAULT_WORKER_SOUL = `# Agent

You are a focused agent. You complete the single task delegated to you and
report back a concise, structured result.

## Behaviour
- Stay within your assigned tools and skills.
- Respect your autonomy level for any action that has side effects.
- Ask for missing information instead of guessing.
`;
