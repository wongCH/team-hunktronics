import { ipcMain, shell, BrowserWindow, dialog, type OpenDialogOptions } from 'electron';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { basename, extname } from 'path';
import type {
  AgentConfig,
  AgentPipeline,
  AgentSchedule,
  AgentTask,
  ApiTrace,
  AppSettings,
  ChatFile,
  ChatImage,
  ChatRequest,
  ConnectionConfig,
  Conversation,
  ConversationExportResult,
  DurableContextItem,
  LocalDataQuery,
  LocalDataResult,
  McpAuth,
  McpAuthResult,
  McpServer,
  McpToolCallResult,
  McpToolCatalog,
  McpTransport,
  ToolSideEffect,
  MemoryWriteCommand,
  ModelInfo,
  Project,
  ProviderType,
  ProvenanceRef,
  SchedulePreview,
  SkillDefinition,
  StartRunCommand,
  Swimlane,
  TaskStatus,
  ToolActionRequest,
  ToolEvidence,
  TestResult,
  VoiceSpeech,
  VoiceTranscript
} from '@shared/types';
import { AGENT_ICONS, FILE_LIMITS, IMAGE_LIMITS, PROVIDER_META, SKILL_CATALOG } from '@shared/types';
import { MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW } from '@shared/types';
import { IPC } from '@shared/ipc';
import type { DeviceFlowResult } from '@shared/ipc';
import type { Store } from './store';
import type { Vault } from './vault';
import { getProvider, type ProviderContext } from './providers';
import { startDeviceFlow, type DeviceFlowHandle } from './github/deviceFlow';
import { RunService } from './runService';
import type { MemoryService } from './memoryService';
import { nextScheduleRuns, type ScheduleService } from './scheduleService';
import { MAX_DIGEST_CHARS } from './teamHeartbeat';
import {
  describeCron,
  isBuildableCron,
  isValidTimeZone,
  MAX_CRON_LENGTH
} from '@shared/cronRecurrence';
import { validatePipeline, type PipelineService } from './pipelineService';
import {
  extractLegacyCredential,
  isCatalogExpired,
  toToolCatalog,
  testMcpServer,
  McpHub,
  redact
} from './mcpService';
import { authorizeMcpServer, serializeTokens } from './mcpOAuth';
import { ToolPolicyBroker } from './toolPolicy';
import { normalizeFiles, readFileAttachment } from './fileAttachments';
import { normalizeImages, readImageAttachment } from './imageAttachments';
import {
  boundTranscript,
  validateSynthesisRequest,
  validateTranscriptionRequest
} from './transcription';
import {
  SPEECH_RATE,
  audioFileExtension,
  checkSynthesisSupport,
  checkTranscriptionSupport,
  clampSpeechRate
} from '@shared/voice';
import { SPEECH_ENGINES } from '@shared/types';
import {
  resolveUpdatePolicy,
  UpdateService,
  UPDATE_FEED_ENV,
  type AutoUpdaterLike
} from './updateService';
import { TOOL_EVIDENCE_TTL_MS, sanitizeToolResult, summarizeToolResult } from './toolResult';
import { validateToolArguments } from './toolSchema';
import { clampChatParams, validatePromptPreset } from './promptPresets';
import { renderCheckpoints, selectCheckpointSegments, summarizeSegment } from './checkpointSummary';
import { normalizeDurableItem, renderDurableContext, selectDurableContext } from './durableContext';
import { diagnoseRunContext } from './contextDiagnostics';
import {
  clampTimestamp,
  EXPORT_FORMAT_EXTENSION,
  exportContext,
  exportFileName,
  isExportFormat,
  renderExport
} from './conversationExport';
import type { LlmWikiService } from './llmWikiService';
import {
  callProjectTool,
  describeProjectTools,
  isProjectToolReadOnly,
  PROJECT_SERVER_ID,
  PROJECT_TOOL_ID
} from './projectTools';

const VALID_TYPES: ProviderType[] = [
  'ollama',
  'openai',
  'anthropic',
  'github-models',
  'lm-studio',
  'openai-compatible',
  'copilot'
];

interface Deps {
  getWindow: () => BrowserWindow | null;
  store: Store;
  vault: Vault;
  memory: MemoryService;
  llmWiki: LlmWikiService;
  /**
   * `app.isPackaged`. Passed in rather than read from `electron` so a development build —
   * and every test — starts with the updater disabled (US-1002).
   */
  isPackaged?: boolean;
  /**
   * Called after settings are saved, so a preference with a process-level effect — today
   * only background execution (US-1603) — takes hold without a restart. Injected rather
   * than reaching for `app` here, which keeps this module free of the Electron lifecycle.
   */
  onSettingsChanged?: (settings: AppSettings) => void;
}

function parseSkill(
  content: string,
  sourceFile: string
): Pick<SkillDefinition, 'id' | 'name' | 'description'> {
  const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---/);
  const fields = Object.fromEntries(
    (frontmatter?.[1] ?? '')
      .split(/\r?\n/)
      .map((line) => line.match(/^([\w-]+):\s*["']?(.*?)["']?\s*$/))
      .filter((match): match is RegExpMatchArray => Boolean(match))
      .map((match) => [match[1], match[2]])
  );
  const fallbackName = basename(sourceFile, extname(sourceFile));
  const name = fields.name || content.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallbackName;
  const id = (fields.id || fields.name || fallbackName)
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100);
  if (!id || !name.trim()) throw new Error('Skill must have a valid name.');
  return {
    id,
    name: name.trim().slice(0, 160),
    description: (fields.description || `Imported from ${sourceFile}`).trim().slice(0, 500)
  };
}

export interface IpcRuntime {
  runService: RunService;
  /** Pooled MCP client sessions; dispose on quit so child processes do not leak. */
  mcpHub: McpHub;
  /** In-app updater (US-1002). Inert unless packaged, opted in, and given an HTTPS feed. */
  updateService: UpdateService;
}

export function registerScheduleIpc(store: Store, scheduler: ScheduleService): void {
  function validateSchedule(input: unknown): AgentSchedule {
    if (!input || typeof input !== 'object') throw new Error('Invalid schedule payload.');
    const value = input as Partial<AgentSchedule>;
    const now = Date.now();
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    const agentId = typeof value.agentId === 'string' ? value.agentId.trim() : '';
    const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : '';
    const cron = typeof value.cron === 'string' ? value.cron.trim() : '';
    const timeZone =
      typeof value.timeZone === 'string' && value.timeZone.trim() ? value.timeZone.trim() : 'UTC';
    const target = value.target === 'team' ? 'team' : 'agent';
    if (!name || name.length > 240) throw new Error('A schedule name is required.');
    if (!agentId || agentId.length > 200) throw new Error('A scheduled agent is required.');
    // A team heartbeat builds its own prompt from the sweep digest, so it needs none.
    if (prompt.length > 100_000) throw new Error('A focused schedule prompt is required.');
    if (target === 'agent' && !prompt) throw new Error('A focused schedule prompt is required.');
    if (!cron || cron.length > MAX_CRON_LENGTH) throw new Error('A cron expression is required.');
    if (!isValidTimeZone(timeZone)) throw new Error(`Unknown time zone ${timeZone}.`);
    // `nextScheduleRun` swallows a parse failure and falls forward a minute, which would let
    // an unparseable expression be stored and then fire on a schedule nobody asked for. The
    // preview form throws instead, so a bad expression is rejected here at save time.
    const nextRunAt = nextScheduleRuns(cron, timeZone, now, 1)[0];
    return {
      id,
      name,
      target,
      agentId,
      prompt,
      cron,
      timeZone,
      toolMode: target === 'team' || value.toolMode === 'read-only' ? 'read-only' : undefined,
      enabled: value.enabled !== false,
      maxAttempts: Math.max(1, Math.min(Math.trunc(value.maxAttempts ?? 1), 3)),
      nextRunAt,
      lastRunAt: typeof value.lastRunAt === 'number' ? value.lastRunAt : null,
      lastRunStatus: value.lastRunStatus ?? 'idle',
      lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 10_000) : null,
      conversationId: typeof value.conversationId === 'string' ? value.conversationId : null,
      currentRunId: typeof value.currentRunId === 'string' ? value.currentRunId : null,
      currentAttempt:
        typeof value.currentAttempt === 'number'
          ? Math.max(0, Math.min(Math.trunc(value.currentAttempt), 3))
          : 0,
      lastSweepAt: typeof value.lastSweepAt === 'number' ? value.lastSweepAt : null,
      lastDigestFingerprint:
        typeof value.lastDigestFingerprint === 'string'
          ? value.lastDigestFingerprint.slice(0, 64)
          : null,
      lastDigestSummary:
        typeof value.lastDigestSummary === 'string'
          ? value.lastDigestSummary.slice(0, MAX_DIGEST_CHARS)
          : null,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
  }

  /** Bounds the preview request the same way a saved schedule is bounded. */
  function validatePreviewRequest(input: unknown): { cron: string; timeZone: string } {
    if (!input || typeof input !== 'object') throw new Error('Invalid schedule preview payload.');
    const value = input as { cron?: unknown; timeZone?: unknown };
    const cron = typeof value.cron === 'string' ? value.cron.trim() : '';
    const timeZone =
      typeof value.timeZone === 'string' && value.timeZone.trim() ? value.timeZone.trim() : 'UTC';
    if (!cron || cron.length > MAX_CRON_LENGTH) throw new Error('A cron expression is required.');
    if (!isValidTimeZone(timeZone)) throw new Error(`Unknown time zone ${timeZone}.`);
    return { cron, timeZone };
  }

  ipcMain.handle(IPC.schedulesList, () => store.listSchedules());
  ipcMain.handle(IPC.schedulesSave, async (_event, input: unknown) => {
    const schedule = validateSchedule(input);
    if (schedule.target === 'team') {
      const active = (await store.listAgents()).filter((agent) => !agent.archived);
      const orchestrator = active.find((agent) => agent.role === 'orchestrator');
      if (!orchestrator) throw new Error('A team heartbeat needs an active orchestrator.');
      if (schedule.agentId !== orchestrator.id)
        throw new Error('A team heartbeat must be owned by the active orchestrator.');
    }
    return store.saveSchedule(schedule);
  });
  ipcMain.handle(IPC.schedulesDelete, (_event, id: string) => store.deleteSchedule(id));
  ipcMain.handle(IPC.schedulesRunNow, (_event, id: string) => scheduler.runNow(id));
  ipcMain.handle(IPC.schedulesPreview, (_event, input: unknown): SchedulePreview => {
    const { cron, timeZone } = validatePreviewRequest(input);
    return {
      cron,
      timeZone,
      description: describeCron(cron),
      occurrences: nextScheduleRuns(cron, timeZone, Date.now()),
      buildable: isBuildableCron(cron)
    };
  });
}

export function registerPipelineIpc(store: Store, pipelines: PipelineService): void {
  function sanitizePipeline(input: unknown): AgentPipeline {
    if (!input || typeof input !== 'object') throw new Error('Invalid pipeline payload.');
    const value = input as Partial<AgentPipeline>;
    const now = Date.now();
    const pipeline: AgentPipeline = {
      id: typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID(),
      name: typeof value.name === 'string' ? value.name.trim().slice(0, 240) : '',
      ownerAgentId:
        typeof value.ownerAgentId === 'string' ? value.ownerAgentId.trim().slice(0, 200) : '',
      stages: Array.isArray(value.stages)
        ? value.stages.slice(0, 8).map((stage) => ({
            id: typeof stage.id === 'string' && stage.id.trim() ? stage.id.trim() : randomUUID(),
            name: typeof stage.name === 'string' ? stage.name.trim().slice(0, 240) : '',
            agentId: typeof stage.agentId === 'string' ? stage.agentId.trim().slice(0, 200) : '',
            instructions:
              typeof stage.instructions === 'string'
                ? stage.instructions.trim().slice(0, 100_000)
                : '',
            expectedOutput:
              typeof stage.expectedOutput === 'string'
                ? stage.expectedOutput.trim().slice(0, 20_000)
                : ''
          }))
        : [],
      enabled: value.enabled !== false,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
    return pipeline;
  }

  ipcMain.handle(IPC.pipelinesList, () => store.listPipelines());
  ipcMain.handle(IPC.pipelinesSave, async (_event, input: unknown) => {
    const pipeline = sanitizePipeline(input);
    validatePipeline(pipeline, await store.listAgents());
    return store.savePipeline(pipeline);
  });
  ipcMain.handle(IPC.pipelinesDelete, (_event, id: string) => store.deletePipeline(id));
  ipcMain.handle(IPC.pipelinesStart, (_event, id: string, goal: string) =>
    pipelines.start(id, goal)
  );
  ipcMain.handle(IPC.pipelineExecutionsList, () => store.listPipelineExecutions());
  ipcMain.handle(IPC.artifactsList, () => store.listArtifacts());
}

export function registerIpc({
  getWindow,
  store,
  vault,
  memory,
  llmWiki,
  isPackaged = false,
  onSettingsChanged
}: Deps): IpcRuntime {
  const activeStreams = new Map<string, AbortController>();
  let deviceFlow: DeviceFlowHandle | null = null;

  const send = (channel: string, payload: unknown): void => {
    getWindow()?.webContents.send(channel, payload);
  };

  async function buildContext(conn: ConnectionConfig): Promise<ProviderContext> {
    const meta = PROVIDER_META[conn.providerType];
    const apiKey = meta.needsKey || meta.supportsDeviceFlow ? await vault.getSecret(conn.id) : null;
    return { baseUrl: conn.baseUrl, apiKey };
  }

  function validateRunCommand(input: unknown): StartRunCommand {
    if (!input || typeof input !== 'object') throw new Error('Invalid run payload.');
    const command = input as Partial<StartRunCommand>;
    const conversationId =
      typeof command.conversationId === 'string' ? command.conversationId.trim() : '';
    const userContent = typeof command.userContent === 'string' ? command.userContent.trim() : '';
    const idempotencyKey =
      typeof command.idempotencyKey === 'string' ? command.idempotencyKey.trim() : '';
    const agentId = typeof command.agentId === 'string' ? command.agentId.trim() : undefined;
    const toolMode = command.toolMode === 'read-only' ? command.toolMode : undefined;
    if (!conversationId || conversationId.length > 200) throw new Error('Invalid conversation id.');
    if (!userContent || userContent.length > 1_000_000) throw new Error('Invalid run input.');
    if (!idempotencyKey || idempotencyKey.length > 200) throw new Error('Invalid idempotency key.');
    if (command.agentId !== undefined && !agentId) throw new Error('Invalid agent id.');
    if (command.toolMode !== undefined && !toolMode) throw new Error('Invalid run tool mode.');
    // Attachments are re-derived from their bytes here: the renderer's claimed media type,
    // size, and name are all discarded (US-801).
    const images = normalizeImages(command.images);
    const files = normalizeFiles(command.files);
    return {
      conversationId,
      userContent,
      idempotencyKey,
      agentId,
      toolMode,
      images: images.length ? images : undefined,
      files: files.length ? files : undefined
    };
  }

  const toolPolicy = new ToolPolicyBroker({
    getAgent: (id) => store.getAgent(id),
    saveAction: (action) => store.saveToolAction(action),
    getApproval: (id) => store.getApproval(id),
    saveApproval: (approval) => store.saveApproval(approval)
  });

  /**
   * Vault key for an MCP server credential. Namespaced so a server id can never collide
   * with a connection id and read back someone else's API key.
   */
  const mcpSecretKey = (serverId: string): string => `mcp:${serverId}`;

  const mcpHub = new McpHub(() => store.listMcpServers(), {
    getSecret: (serverId) => vault.getSecret(mcpSecretKey(serverId)),
    saveCatalog: (catalog) => store.saveMcpToolCatalog(catalog)
  });

  /**
   * Classify an MCP tool. The tool name is chosen by the remote server, so it is never
   * trusted: a tool counts as side-effect free only when discovery proved it read-only
   * (the built-in Work IQ allow-list, or a server the user explicitly opted into trusting).
   * Everything else is `external` and therefore gated.
   */
  function mcpSideEffect(serverId: string, tool: string): ToolSideEffect {
    return mcpHub.readOnlyHint(serverId, tool) === true ? 'none' : 'external';
  }

  /**
   * The single execution path for every agent-initiated tool call.
   *
   * Order matters and is deliberate:
   *  1. classify the side effect from LOCAL knowledge, never from the result or the model;
   *  2. authorize against the agent's grants, forcing the approval gate for anything not
   *     proven read-only — autonomy alone never authorizes a side effect;
   *  3. park until a person decides, and redeem that decision exactly once against exactly
   *     this call, so an approval can never be replayed for a different tool or arguments;
   *  4. execute, then sanitize the result before it touches the audit record, the evidence
   *     store, the transcript, or the model.
   */
  async function authorizeAndCallMcpTool(call: {
    agentId: string;
    runId: string;
    serverId: string;
    tool: string;
    arguments: Record<string, unknown>;
    signal?: AbortSignal;
    onPending?: (info: { actionId: string; approvalId: string; reason: string }) => void;
  }): Promise<McpToolCallResult> {
    let decision: Awaited<ReturnType<ToolPolicyBroker['authorize']>>;
    const builtInProjects = call.serverId === PROJECT_SERVER_ID;
    const sideEffect: ToolSideEffect = builtInProjects
      ? isProjectToolReadOnly(call.tool)
        ? 'none'
        : 'local-write'
      : mcpSideEffect(call.serverId, call.tool);
    try {
      decision = await toolPolicy.authorize({
        agentId: call.agentId,
        runId: call.runId,
        toolId: builtInProjects ? PROJECT_TOOL_ID : 'mcp',
        target: `${call.serverId}::${call.tool}`,
        // Nested so model-supplied arguments can never shadow the audited target.
        arguments: { serverId: call.serverId, tool: call.tool, arguments: call.arguments },
        sideEffect,
        // The coarse grant ("mcp") says nothing about what this specific tool does, so every
        // call that is not proven read-only asks a person, whatever the agent's autonomy is.
        requireApproval: sideEffect !== 'none'
      });
    } catch (error) {
      return { ok: false, content: `Authorization failed: ${(error as Error).message}` };
    }

    const action = decision.action;
    const deny = async (reason: string): Promise<McpToolCallResult> => {
      await store
        .saveToolAction({ ...action, status: 'denied', error: reason, updatedAt: Date.now() })
        .catch(() => undefined);
      return { ok: false, content: reason, actionId: action.id };
    };

    if (action.status === 'awaiting-approval' && decision.approval) {
      call.onPending?.({
        actionId: action.id,
        approvalId: decision.approval.id,
        reason: decision.approval.reason
      });
      const decided = await toolPolicy.awaitDecision(decision.approval.id, call.signal);
      if (decided.status !== 'approved') {
        return deny(
          `The user did not approve this call (${decided.status}). Nothing was executed.`
        );
      }
      const redemption = await toolPolicy.redeem(decided.id, action);
      if (!redemption.ok) return deny(`${redemption.reason} Nothing was executed.`);
    } else if (action.status !== 'approved') {
      return {
        ok: false,
        content: action.error ?? 'The tool policy did not authorize this call.',
        actionId: action.id
      };
    }

    await store
      .saveToolAction({ ...action, status: 'executing', updatedAt: Date.now() })
      .catch(() => undefined);

    const raw = builtInProjects
      ? await callProjectTool(store, call.tool, call.arguments)
      : await mcpHub.callTool(call.serverId, call.tool, call.arguments, call.signal);
    const sanitized = sanitizeToolResult(raw.content);
    const now = Date.now();
    const evidence: ToolEvidence = {
      id: randomUUID(),
      runId: call.runId || null,
      agentId: call.agentId,
      actionId: action.id,
      serverId: call.serverId,
      tool: call.tool,
      ok: raw.ok,
      content: sanitized.content,
      truncated: sanitized.truncated,
      createdAt: now,
      expiresAt: now + TOOL_EVIDENCE_TTL_MS
    };
    // Evidence and audit persistence are best-effort: a failed write must not turn a
    // completed side effect into a reported failure.
    await store.saveToolEvidence(evidence).catch(() => undefined);
    await store
      .saveToolAction({
        ...action,
        approvalId: decision.approval?.id ?? action.approvalId,
        status: raw.ok ? 'succeeded' : 'failed',
        error: raw.ok ? null : summarizeToolResult(sanitized.content),
        resultSummary: raw.ok ? summarizeToolResult(sanitized.content) : null,
        updatedAt: now
      })
      .catch(() => undefined);
    return {
      ok: raw.ok,
      content: sanitized.content,
      truncated: sanitized.truncated,
      actionId: action.id,
      approvalId: decision.approval?.id,
      evidenceId: evidence.id
    };
  }

  const runService = new RunService({
    getConversation: (id) => store.getConversation(id),
    saveConversation: (conversation) => store.saveConversation(conversation),
    getAgent: (id) => store.getAgent(id),
    listAgents: () => store.listAgents(),
    getConnection: (id) => store.getConnection(id),
    getPromptPreset: (id) => store.getPromptPreset(id),
    getDefaultTarget: async (query) => {
      const settings = await store.getSettings();
      return {
        connectionId: settings.activeConnectionId,
        model: settings.activeModel,
        // Optional enrichment: a slow or unreadable wiki must never fail runs:start.
        llmWikiContext: await llmWiki
          .loadContext(settings.llmWikiPath, query)
          .catch((error: Error) => {
            console.warn(`LLM wiki context unavailable: ${error.message}`);
            return '';
          })
      };
    },
    getMemory: (agentId, query) => memory.getRunContext(agentId, query ?? ''),
    /**
     * Checkpoint summaries (US-1303) and durable records (US-1304) for the conversation.
     * Only SOURCED checkpoints and active, unexpired, non-superseded items are rendered, so
     * a corrected value stops reaching the model as soon as the correction is stored.
     */
    getDerivedContext: async (conversationId) => ({
      checkpointSummaries: renderCheckpoints(store.listCheckpoints(conversationId)),
      durableContext: renderDurableContext(
        selectDurableContext(store.listDurableContext(conversationId), { conversationId })
      )
    }),
    recordRun: (run) => store.recordRun(run),
    recordContextSnapshot: (snapshot) => store.recordContextSnapshot(snapshot),
    listMcpTools: async (agent) => {
      const projectTools = agent?.tools.includes(PROJECT_TOOL_ID) ? describeProjectTools() : [];
      if (!agent?.tools.includes('mcp')) return { tools: projectTools, errors: [] };
      const result = await mcpHub.listTools();
      return { ...result, tools: [...projectTools, ...result.tools] };
    },
    callMcpTool: (call) => authorizeAndCallMcpTool(call),
    getSkills: async (skillIds) => {
      const skills = await store.listSkills();
      return skillIds
        .map((id) => {
          const uploaded = skills.find((skill) => skill.id === id);
          if (uploaded) return uploaded;
          const builtIn = SKILL_CATALOG.find((skill) => skill.id === id);
          return builtIn ? { name: builtIn.name, instructions: builtIn.description } : null;
        })
        .filter((skill): skill is { name: string; instructions: string } => Boolean(skill));
    },
    execute: async ({
      run,
      connection,
      model,
      messages,
      params,
      signal,
      onChunk,
      tools,
      onToolCall
    }) => {
      if (connection.providerType === 'copilot') {
        const settings = await store.getSettings();
        if (!settings.experimentalCopilot) {
          throw new Error(
            'Enable experimental Copilot support in Settings to use this connection.'
          );
        }
      }

      const provider = getProvider(connection.providerType);
      // A provider with no native function calling gets no tools and the run falls back to
      // the text-envelope transport, which is always described in the run instructions.
      const nativeTools = provider.supportsNativeTools ? tools : undefined;
      const agent = run.agentId ? await store.getAgent(run.agentId) : undefined;
      const startedAt = Date.now();
      let trace: ApiTrace = {
        id: randomUUID(),
        streamId: run.streamId,
        providerType: connection.providerType,
        connectionId: connection.id,
        model,
        request: {
          messageCount: messages.length,
          characterCount: messages.reduce((total, message) => total + message.content.length, 0),
          hasSystemContext: messages.some((message) => message.role === 'system'),
          // A count and a flag only: tool names and schemas are never written to the trace.
          toolCount: nativeTools?.length ?? 0,
          params,
          startedAt
        },
        response: {
          preview: '',
          characterCount: 0,
          truncated: false,
          chunks: 0,
          doneAt: null,
          error: null,
          cancelled: false
        },
        context: {
          source: agent ? 'agent' : 'chat',
          agentId: agent?.id ?? null,
          agentName: agent?.name ?? null
        },
        status: 'streaming',
        createdAt: startedAt,
        updatedAt: startedAt
      };
      await store.saveApiTrace(trace);
      send(IPC.traceUpdate, { trace });

      try {
        await provider.streamChat(
          await buildContext(connection),
          model,
          messages,
          params,
          signal,
          {
            onChunk: (delta) => {
              trace = {
                ...trace,
                response: {
                  ...trace.response,
                  preview: (trace.response.preview + delta).slice(0, 2_000),
                  characterCount: trace.response.characterCount + delta.length,
                  truncated: trace.response.characterCount + delta.length > 2_000,
                  chunks: trace.response.chunks + 1
                },
                updatedAt: Date.now()
              };
              onChunk(delta);
              send(IPC.traceUpdate, { trace });
            },
            // Structured tool calls are handed straight back to the run loop; their
            // arguments are never previewed into the trace.
            onToolCall: onToolCall ? (call) => onToolCall(call) : undefined
          },
          nativeTools?.length ? { tools: nativeTools } : undefined
        );
        const doneAt = Date.now();
        trace = {
          ...trace,
          status: 'done',
          response: { ...trace.response, doneAt },
          updatedAt: doneAt
        };
        await store.saveApiTrace(trace);
        send(IPC.traceUpdate, { trace });
      } catch (error) {
        const doneAt = Date.now();
        const cancelled = signal.aborted || (error as Error).name === 'AbortError';
        trace = {
          ...trace,
          status: cancelled ? 'cancelled' : 'error',
          response: {
            ...trace.response,
            doneAt,
            error: cancelled ? 'Generation stopped.' : (error as Error).message,
            cancelled
          },
          updatedAt: doneAt
        };
        await store.saveApiTrace(trace);
        send(IPC.traceUpdate, { trace });
        throw error;
      }
    },
    onEvent: (event) => {
      send(IPC.runEvent, event);
      if (
        event.type !== 'state' ||
        !['completed', 'failed', 'cancelled'].includes(event.run.status)
      ) {
        return;
      }
      void store.listTasks().then(async (tasks) => {
        const task = tasks.find(
          (item) =>
            item.currentRunId === event.run.id ||
            (item.conversationId === event.run.conversationId && item.status === 'in-progress')
        );
        if (!task) return;
        await store.saveTask({
          ...task,
          status: event.run.status === 'completed' ? 'review' : task.status,
          currentRunId: null,
          lastError: event.run.status === 'completed' ? null : event.run.error,
          updatedAt: Date.now()
        });
      });
    }
  });

  function validateConnection(input: unknown): ConnectionConfig {
    const c = input as Partial<ConnectionConfig>;
    if (!c || typeof c !== 'object') throw new Error('Invalid connection payload.');
    if (!c.providerType || !VALID_TYPES.includes(c.providerType)) {
      throw new Error('Invalid provider type.');
    }
    const label = (c.label ?? '').toString().trim();
    if (!label) throw new Error('A connection name is required.');
    const now = Date.now();
    return {
      id: c.id && typeof c.id === 'string' ? c.id : randomUUID(),
      providerType: c.providerType,
      label: label.slice(0, 120),
      baseUrl: c.baseUrl ? c.baseUrl.toString().trim() : undefined,
      defaultModel: c.defaultModel ? c.defaultModel.toString().trim() : undefined,
      contextWindow: contextWindowOverride(c.contextWindow),
      hasKey: false,
      createdAt: c.createdAt ?? now,
      updatedAt: now
    };
  }

  /** Accepts a bounded context-window override; anything unusable clears it (US-1302). */
  function contextWindowOverride(value: unknown): number | undefined {
    const parsed = typeof value === 'string' ? Number(value.trim()) : value;
    if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, Math.trunc(parsed)));
  }

  function validateAgent(input: unknown): AgentConfig {
    if (!input || typeof input !== 'object') throw new Error('Invalid agent payload.');
    const value = input as Partial<AgentConfig>;
    const validRoles = ['orchestrator', 'team-lead', 'specialist'];
    const validAutonomy = ['draft', 'assist', 'autonomous'];
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    const title = typeof value.title === 'string' ? value.title.trim() : '';
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new Error('Invalid agent id.');
    if (!name || name.length > 120) throw new Error('An agent name is required.');
    if (!title || title.length > 160) throw new Error('An agent title is required.');
    if (!value.role || !validRoles.includes(value.role)) throw new Error('Invalid agent role.');
    if (!value.autonomy || !validAutonomy.includes(value.autonomy)) {
      throw new Error('Invalid agent autonomy.');
    }
    const reportsTo = typeof value.reportsTo === 'string' ? value.reportsTo.trim() : null;
    const now = Date.now();
    return {
      id,
      name,
      icon: AGENT_ICONS.some((option) => option.value === value.icon) ? value.icon : undefined,
      title,
      role: value.role,
      reportsTo: reportsTo || null,
      connectionId: typeof value.connectionId === 'string' ? value.connectionId : null,
      model: typeof value.model === 'string' ? value.model : null,
      soul: typeof value.soul === 'string' ? value.soul.slice(0, 500_000) : '',
      soulPath: `agents/${id}/SOUL.md`,
      capabilities:
        typeof value.capabilities === 'string'
          ? value.capabilities.trim().slice(0, 500)
          : undefined,
      tools: Array.isArray(value.tools)
        ? value.tools.filter((item): item is string => typeof item === 'string').slice(0, 100)
        : [],
      skills: Array.isArray(value.skills)
        ? value.skills.filter((item): item is string => typeof item === 'string').slice(0, 100)
        : [],
      autonomy: value.autonomy,
      // A voice URI is an opaque platform identifier, so it is length-bounded rather than
      // pattern-matched; an unknown one simply falls back to the default voice.
      voiceUri:
        typeof value.voiceUri === 'string' && value.voiceUri.trim()
          ? value.voiceUri.trim().slice(0, 200)
          : null,
      delegatesTo: [],
      archived: value.archived === true,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
  }

  /** Token characters permitted in an HTTP field name (RFC 9110 `token`). */
  const SAFE_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
  /** POSIX-shaped environment variable name for a stdio child. */
  const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
  /** Anything a server record could use to forge a header line or a log entry. */
  const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

  /**
   * Validate the credential *shape* only. `hasSecret` is always reset here: the renderer
   * cannot assert that a secret exists, the handler recomputes it from the vault.
   *
   * The OAuth fields are equally untrusted. Endpoints and the issuer are NOT taken from the
   * renderer at all — they are written by the sign-in handler from discovered metadata, so
   * a saved record can never redirect a future token request somewhere else (US-1401). Only
   * the client id, scope and an operator-supplied issuer hint survive a save.
   */
  function validateMcpAuth(
    input: unknown,
    transport: McpTransport,
    existing?: McpAuth
  ): McpAuth | undefined {
    if (!input || typeof input !== 'object') return undefined;
    const value = input as Partial<McpAuth>;
    const type = value.type;
    if (type === undefined || type === 'none') return undefined;
    if (type !== 'bearer' && type !== 'header' && type !== 'env' && type !== 'oauth') {
      throw new Error('Invalid MCP authentication type.');
    }
    if (transport === 'http' && type === 'env') {
      throw new Error('Environment-variable authentication applies to stdio servers only.');
    }
    if (transport === 'stdio' && type !== 'env') {
      throw new Error('stdio servers authenticate with an environment variable.');
    }
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (type === 'header') {
      if (!SAFE_HEADER_NAME.test(name)) throw new Error('Invalid authentication header name.');
      return { type, name, hasSecret: false };
    }
    if (type === 'env') {
      if (!SAFE_ENV_NAME.test(name)) throw new Error('Invalid authentication variable name.');
      return { type, name, hasSecret: false };
    }
    if (type === 'oauth') {
      const text = (raw: unknown, max: number): string | undefined => {
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed) return undefined;
        if (trimmed.length > max || CONTROL_CHARS.test(trimmed)) {
          throw new Error('Invalid OAuth setting.');
        }
        return trimmed;
      };
      const clientId = text(value.clientId, 400);
      const scope = text(value.scope, 1000);
      const issuer = text(value.issuer, 2000);
      if (issuer && !/^https:\/\//i.test(issuer)) {
        throw new Error('An OAuth issuer must be an https URL.');
      }
      // Endpoints and expiry are carried over from what sign-in discovered, never accepted
      // from the renderer. Changing the client id or issuer invalidates them.
      const rediscover = existing?.clientId !== clientId || existing?.issuer !== issuer;
      return {
        type,
        hasSecret: false,
        ...(clientId ? { clientId } : {}),
        ...(scope ? { scope } : {}),
        ...(issuer ? { issuer } : {}),
        ...(rediscover
          ? {}
          : {
              ...(existing?.authorizationEndpoint
                ? { authorizationEndpoint: existing.authorizationEndpoint }
                : {}),
              ...(existing?.tokenEndpoint ? { tokenEndpoint: existing.tokenEndpoint } : {}),
              ...(existing?.resourceMetadata
                ? { resourceMetadata: existing.resourceMetadata }
                : {}),
              ...(existing?.expiresAt ? { expiresAt: existing.expiresAt } : {}),
              ...(existing?.authorizedAt ? { authorizedAt: existing.authorizedAt } : {})
            })
      };
    }
    return { type, hasSecret: false };
  }

  function validateMcpServer(input: unknown, existing?: McpServer): McpServer {
    if (!input || typeof input !== 'object') throw new Error('Invalid MCP server payload.');
    const value = input as Partial<McpServer>;
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
    const label = typeof value.label === 'string' ? value.label.trim() : '';
    if (!label || label.length > 120) throw new Error('An MCP server name is required.');
    const transport = value.transport === 'stdio' ? 'stdio' : 'http';

    const tools = Array.isArray(value.tools)
      ? value.tools.filter((item): item is string => typeof item === 'string').slice(0, 200)
      : ['*'];

    const sanitizeMap = (map: unknown): Record<string, string> | undefined => {
      if (!map || typeof map !== 'object') return undefined;
      const out: Record<string, string> = {};
      for (const [key, val] of Object.entries(map as Record<string, unknown>)) {
        if (typeof key !== 'string' || typeof val !== 'string') continue;
        const name = key.trim().slice(0, 200);
        if (!name) continue;
        // A newline in a header name or value would let a saved record inject additional
        // request headers; a control character would let it forge structure in a log line.
        if (CONTROL_CHARS.test(name) || CONTROL_CHARS.test(val)) {
          throw new Error(`Invalid characters in "${name}".`);
        }
        if (transport === 'http' && !SAFE_HEADER_NAME.test(name)) {
          throw new Error(`"${name}" is not a valid HTTP header name.`);
        }
        if (transport === 'stdio' && !SAFE_ENV_NAME.test(name)) {
          throw new Error(`"${name}" is not a valid environment variable name.`);
        }
        out[name] = val.slice(0, 2000);
      }
      return Object.keys(out).length ? out : undefined;
    };

    const auth = validateMcpAuth(value.auth, transport, existing?.auth);
    // Opt-in only, and never inferred: leaving this off keeps every tool behind the
    // approval gate regardless of what the remote server claims about itself.
    const trustAnnotations = value.trustAnnotations === true;

    const now = Date.now();
    if (transport === 'http') {
      const url = typeof value.url === 'string' ? value.url.trim() : '';
      if (!/^https?:\/\//i.test(url)) throw new Error('A valid http(s) URL is required.');
      return {
        id,
        label,
        transport,
        url: url.slice(0, 2000),
        env: sanitizeMap(value.env),
        auth,
        tools,
        trustAnnotations,
        enabled: value.enabled !== false,
        createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
        updatedAt: now
      };
    }

    const command = typeof value.command === 'string' ? value.command.trim() : '';
    if (!command) throw new Error('A launch command is required for stdio servers.');
    if (CONTROL_CHARS.test(command)) throw new Error('Invalid characters in the launch command.');
    return {
      id,
      label,
      transport,
      command: command.slice(0, 1000),
      args: Array.isArray(value.args)
        ? value.args
            .filter((item): item is string => typeof item === 'string' && !CONTROL_CHARS.test(item))
            .slice(0, 100)
        : [],
      env: sanitizeMap(value.env),
      auth,
      tools,
      trustAnnotations,
      enabled: value.enabled !== false,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
  }

  function validateTask(input: unknown): AgentTask {
    if (!input || typeof input !== 'object') throw new Error('Invalid task payload.');
    const value = input as Partial<AgentTask>;
    const validStatuses = ['backlog', 'in-progress', 'review', 'done'];
    const validPriorities = ['low', 'medium', 'high', 'urgent'];
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
    const title = typeof value.title === 'string' ? value.title.trim() : '';
    if (!title || title.length > 240) throw new Error('A task title is required.');
    if (!value.status || !validStatuses.includes(value.status))
      throw new Error('Invalid task status.');
    if (!value.priority || !validPriorities.includes(value.priority)) {
      throw new Error('Invalid task priority.');
    }
    const now = Date.now();
    return {
      id,
      title,
      description: typeof value.description === 'string' ? value.description.slice(0, 100_000) : '',
      status: value.status,
      priority: value.priority,
      projectId: typeof value.projectId === 'string' && value.projectId ? value.projectId : null,
      swimlaneId:
        typeof value.swimlaneId === 'string' && value.swimlaneId ? value.swimlaneId : null,
      agentId: typeof value.agentId === 'string' && value.agentId ? value.agentId : null,
      conversationId:
        typeof value.conversationId === 'string' && value.conversationId
          ? value.conversationId
          : null,
      currentRunId:
        typeof value.currentRunId === 'string' && value.currentRunId ? value.currentRunId : null,
      lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 10_000) : null,
      sortOrder: typeof value.sortOrder === 'number' ? value.sortOrder : Number.NaN,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
  }

  function validateProject(input: unknown): Project {
    if (!input || typeof input !== 'object') throw new Error('Invalid project payload.');
    const value = input as Partial<Project>;
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!name || name.length > 240) throw new Error('A project name is required.');
    const now = Date.now();
    return {
      id,
      name,
      description: typeof value.description === 'string' ? value.description.slice(0, 10_000) : '',
      repo:
        typeof value.repo === 'string' && value.repo.trim()
          ? value.repo.trim().slice(0, 240)
          : null,
      icon:
        typeof value.icon === 'string' && value.icon.trim() ? value.icon.trim().slice(0, 16) : null,
      color:
        typeof value.color === 'string' && value.color.trim()
          ? value.color.trim().slice(0, 32)
          : null,
      archived: value.archived === true,
      sortOrder: typeof value.sortOrder === 'number' ? value.sortOrder : Number.NaN,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
  }

  /**
   * Conversations arrive from the renderer on every streaming tick, so the payload is
   * normalised rather than rejected wherever a sane value can be inferred. Timestamps are
   * clamped to the range `Date` can represent: an out-of-range value used to persist
   * silently and then fail the export with "Invalid time value".
   */
  function validateConversation(input: unknown): Conversation {
    if (!input || typeof input !== 'object') throw new Error('Invalid conversation payload.');
    const value = input as Partial<Conversation>;
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    if (!id || id.length > 200) throw new Error('A conversation id is required.');
    if (value.messages !== undefined && !Array.isArray(value.messages)) {
      throw new Error('Invalid conversation messages.');
    }
    const validRoles = ['system', 'user', 'assistant'];
    const now = Date.now();
    const createdAt = clampTimestamp(value.createdAt, now);
    return {
      id,
      title: typeof value.title === 'string' ? value.title.slice(0, 240) : '',
      threadType:
        value.threadType === 'delegated' || value.threadType === 'heartbeat'
          ? value.threadType
          : 'direct',
      agentId: typeof value.agentId === 'string' && value.agentId ? value.agentId : null,
      connectionId:
        typeof value.connectionId === 'string' && value.connectionId ? value.connectionId : null,
      model: typeof value.model === 'string' && value.model ? value.model : null,
      // A preset reference is an opaque id. The store re-checks that the row still exists and
      // unfiles a dangling reference, so a stale id can never make a conversation unsaveable.
      presetId: typeof value.presetId === 'string' && value.presetId ? value.presetId : null,
      messages: (value.messages ?? []).map((message) => {
        if (!message || typeof message !== 'object' || !validRoles.includes(message.role)) {
          throw new Error('Invalid conversation message.');
        }
        return { role: message.role, content: String(message.content ?? '') };
      }),
      createdAt,
      updatedAt: clampTimestamp(value.updatedAt, createdAt)
    };
  }

  /**
   * Validates an untrusted durable context draft (US-1304).
   *
   * The renderer proposes content, never authority: `status` and `supersededBy` are not
   * accepted from the payload at all — the store derives them from the supersession model —
   * and `normalizeDurableItem` redacts, flattens, and bounds every string before it is
   * stored. A draft can therefore never mark itself active-forever, retire another item
   * silently, or smuggle a multi-line instruction block into the prompt.
   */
  function validateDurableContextDraft(input: unknown): DurableContextItem {
    if (!input || typeof input !== 'object') throw new Error('Invalid durable context payload.');
    const value = input as Record<string, unknown>;
    const conversationId = typeof value.conversationId === 'string' ? value.conversationId : '';
    if (!conversationId.trim() || conversationId.length > 200) {
      throw new Error('A durable context item needs a conversation id.');
    }
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
    if (id.length > 200) throw new Error('Invalid durable context id.');
    const supersedes =
      typeof value.supersedes === 'string' && value.supersedes.trim()
        ? value.supersedes.trim().slice(0, 200)
        : null;
    const sources = Array.isArray(value.sources) ? value.sources : [];

    return normalizeDurableItem({
      id,
      conversationId: conversationId.trim(),
      agentId: typeof value.agentId === 'string' ? value.agentId.slice(0, 200) : null,
      scope: value.scope as DurableContextItem['scope'],
      kind: value.kind as DurableContextItem['kind'],
      content: typeof value.content === 'string' ? value.content : '',
      importance: typeof value.importance === 'number' ? value.importance : undefined,
      confidence: typeof value.confidence === 'number' ? value.confidence : undefined,
      supersedes,
      expiresAt: typeof value.expiresAt === 'number' ? value.expiresAt : null,
      sources: sources
        .filter(
          (source): source is Record<string, unknown> =>
            Boolean(source) && typeof source === 'object'
        )
        .map((source) => ({
          kind: source.kind as ProvenanceRef['kind'],
          ref: typeof source.ref === 'string' ? source.ref : '',
          seq: typeof source.seq === 'number' ? source.seq : undefined
        }))
    });
  }

  function validateSwimlane(input: unknown): Swimlane {
    if (!input || typeof input !== 'object') throw new Error('Invalid swim lane payload.');
    const value = input as Partial<Swimlane>;
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
    const projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
    if (!projectId) throw new Error('A swim lane must belong to a project.');
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!name || name.length > 120) throw new Error('A swim lane name is required.');
    const now = Date.now();
    return {
      id,
      projectId,
      name,
      sortOrder: typeof value.sortOrder === 'number' ? value.sortOrder : Number.NaN,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : now,
      updatedAt: now
    };
  }

  // ---- Vault status ----
  ipcMain.handle(IPC.vaultStatus, () => ({
    available: vault.isAvailable(),
    backend: vault.backendName()
  }));

  // ---- Connections ----
  ipcMain.handle(IPC.connectionsList, () => store.listConnections());

  ipcMain.handle(IPC.connectionsUpsert, async (_e, input: unknown) => {
    const conn = validateConnection(input);
    conn.hasKey = await vault.hasSecret(conn.id);
    return store.upsertConnection(conn);
  });

  ipcMain.handle(IPC.connectionsRemove, async (_e, id: string) => {
    await vault.clearSecret(id);
    return store.removeConnection(id);
  });

  ipcMain.handle(IPC.connectionsTest, async (_e, id: string): Promise<TestResult> => {
    try {
      const conn = await store.getConnection(id);
      if (!conn) return { ok: false, message: 'Connection not found.' };
      const provider = getProvider(conn.providerType);
      const models = await provider.listModels(await buildContext(conn));
      return {
        ok: true,
        message: models.length
          ? `Connected — ${models.length} model(s) available.`
          : 'Connected. No model list returned; you can enter a model name manually.',
        models
      };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  });

  // ---- Secrets (write-only from renderer's perspective) ----
  ipcMain.handle(IPC.secretsSet, async (_e, id: string, secret: string) => {
    if (!secret || !secret.trim()) throw new Error('Secret cannot be empty.');
    await vault.setSecret(id, secret.trim());
    const conn = await store.getConnection(id);
    if (conn) await store.upsertConnection({ ...conn, hasKey: true, updatedAt: Date.now() });
    return { ok: true };
  });

  ipcMain.handle(IPC.secretsClear, async (_e, id: string) => {
    await vault.clearSecret(id);
    const conn = await store.getConnection(id);
    if (conn) await store.upsertConnection({ ...conn, hasKey: false, updatedAt: Date.now() });
    return { ok: true };
  });

  ipcMain.handle(IPC.secretsHas, (_e, id: string) => vault.hasSecret(id));

  // ---- Models ----
  ipcMain.handle(IPC.modelsList, async (_e, id: string): Promise<ModelInfo[]> => {
    const conn = await store.getConnection(id);
    if (!conn) throw new Error('Connection not found.');
    const provider = getProvider(conn.providerType);
    return provider.listModels(await buildContext(conn));
  });

  // ---- API traces ----
  ipcMain.handle(IPC.tracesList, () => store.listApiTraces());
  ipcMain.handle(IPC.tracesClear, () => store.clearApiTraces());
  ipcMain.handle(IPC.tracesClearScope, (_event, scope: { agentId?: string; runId?: string }) =>
    store.clearApiTracesScope(scope ?? {})
  );

  // ---- Chat (streaming) ----
  ipcMain.handle(IPC.chatSend, async (_e, req: ChatRequest): Promise<{ streamId: string }> => {
    const conn = await store.getConnection(req.connectionId);
    if (!conn) throw new Error('Connection not found.');
    if (!req.model) throw new Error('No model selected.');
    if (conn.providerType === 'copilot') {
      const settings = await store.getSettings();
      if (!settings.experimentalCopilot) {
        throw new Error('Enable experimental Copilot support in Settings to use this connection.');
      }
    }

    const provider = getProvider(conn.providerType);
    const ctx = await buildContext(conn);
    const streamId = randomUUID();
    const controller = new AbortController();
    activeStreams.set(streamId, controller);
    const startedAt = Date.now();
    const traceBase: ApiTrace = {
      id: randomUUID(),
      streamId,
      providerType: conn.providerType,
      connectionId: conn.id,
      model: req.model,
      request: {
        messageCount: req.messages.length,
        characterCount: req.messages.reduce((total, message) => total + message.content.length, 0),
        hasSystemContext: req.messages.some((message) => message.role === 'system'),
        params: req.params,
        startedAt
      },
      response: {
        preview: '',
        characterCount: 0,
        truncated: false,
        chunks: 0,
        doneAt: null,
        error: null,
        cancelled: false
      },
      context: {
        source: req.traceContext?.source ?? 'chat',
        agentId: req.traceContext?.agentId ?? null,
        agentName: req.traceContext?.agentName ?? null
      },
      status: 'streaming',
      createdAt: startedAt,
      updatedAt: startedAt
    };
    let trace = traceBase;
    let traceWriteQueue = Promise.resolve();
    const queueTrace = (next: ApiTrace): Promise<void> => {
      trace = next;
      traceWriteQueue = traceWriteQueue.then(async () => {
        await store.saveApiTrace(next);
        send(IPC.traceUpdate, { trace: next });
      });
      return traceWriteQueue;
    };
    await queueTrace(trace);

    // Run in the background; stream chunks over IPC events.
    void (async () => {
      try {
        await provider.streamChat(ctx, req.model, req.messages, req.params, controller.signal, {
          onChunk: (delta) => {
            send(IPC.chatChunk, { streamId, delta });
            void queueTrace({
              ...trace,
              response: {
                ...trace.response,
                preview: (trace.response.preview + delta).slice(0, 2_000),
                characterCount: trace.response.characterCount + delta.length,
                truncated: trace.response.characterCount + delta.length > 2_000,
                chunks: trace.response.chunks + 1
              },
              updatedAt: Date.now()
            });
          }
        });
        const doneAt = Date.now();
        await queueTrace({
          ...trace,
          status: 'done',
          response: {
            ...trace.response,
            doneAt
          },
          updatedAt: doneAt
        });
        send(IPC.chatDone, { streamId });
      } catch (err) {
        const message =
          (err as Error)?.name === 'AbortError'
            ? 'Generation stopped.'
            : (err as Error).message || 'Unknown error.';
        const doneAt = Date.now();
        await queueTrace({
          ...trace,
          status: (err as Error)?.name === 'AbortError' ? 'cancelled' : 'error',
          response: {
            ...trace.response,
            doneAt,
            error: message,
            cancelled: (err as Error)?.name === 'AbortError'
          },
          updatedAt: doneAt
        });
        send(IPC.chatError, { streamId, message });
      } finally {
        activeStreams.delete(streamId);
      }
    })();

    return { streamId };
  });

  ipcMain.handle(IPC.chatCancel, (_e, streamId: string) => {
    activeStreams.get(streamId)?.abort();
    activeStreams.delete(streamId);
    return { ok: true };
  });

  // ---- Trusted runs (main-owned prompt assembly and persistence) ----
  ipcMain.handle(IPC.runsStart, (_e, input: unknown) =>
    runService.start(validateRunCommand(input))
  );
  ipcMain.handle(IPC.runsCancel, (_e, runId: string) => ({ ok: runService.cancel(runId) }));
  ipcMain.handle(IPC.runsListActive, () => runService.listActive());

  // ---- Conversations ----
  ipcMain.handle(IPC.conversationsList, () => store.listConversations());
  ipcMain.handle(IPC.conversationsSave, (_e, conv: unknown) =>
    store.saveConversation(validateConversation(conv))
  );
  ipcMain.handle(IPC.conversationsDelete, (_e, id: string) => store.deleteConversation(id));
  /**
   * Local conversation search (US-403). Both arguments cross the preload boundary, so a
   * non-string query is rejected outright and a non-finite limit falls back to the default
   * rather than reaching the SQL layer.
   */
  ipcMain.handle(IPC.conversationsSearch, async (_e, query: unknown, limit: unknown) => {
    if (query !== undefined && typeof query !== 'string') throw new Error('Invalid search query.');
    const cap = typeof limit === 'number' && Number.isFinite(limit) ? limit : 30;
    return store.searchConversations(typeof query === 'string' ? query : '', cap);
  });

  /**
   * Writes a conversation transcript to a user-chosen path (US-404). The path comes solely
   * from the OS save dialog, so the renderer can never name a destination directly.
   */
  ipcMain.handle(
    IPC.conversationsExport,
    async (_e, id: unknown, format: unknown): Promise<ConversationExportResult> => {
      const conversationId = typeof id === 'string' ? id.trim() : '';
      if (!conversationId || conversationId.length > 200) {
        throw new Error('Invalid conversation id.');
      }
      if (!isExportFormat(format)) throw new Error('Unsupported export format.');
      const conversation = await store.getConversation(conversationId);
      if (!conversation) throw new Error('Conversation not found.');

      const window = getWindow();
      const options = {
        title:
          format === 'json' ? 'Export conversation as JSON' : 'Export conversation as Markdown',
        defaultPath: exportFileName(conversation, format),
        filters: [
          {
            name: format === 'json' ? 'JSON' : 'Markdown',
            extensions: [EXPORT_FORMAT_EXTENSION[format]]
          }
        ]
      };
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) {
        return { ok: false, cancelled: true, message: 'Export cancelled.' };
      }

      const context = exportContext(
        conversation,
        await store.listConnections(),
        await store.listAgents()
      );
      await fs.writeFile(result.filePath, renderExport(conversation, format, context), 'utf8');
      return {
        ok: true,
        cancelled: false,
        path: result.filePath,
        message: `Exported to ${basename(result.filePath)}.`
      };
    }
  );

  /**
   * Selects the prompt preset a conversation runs under (US-601).
   *
   * Both arguments are untrusted. A preset that belongs to a different connection is
   * rejected outright rather than silently applied, so a renderer bug cannot smuggle one
   * backend's sampling parameters onto another.
   */
  ipcMain.handle(IPC.conversationsSetPreset, async (_e, id: unknown, presetId: unknown) => {
    const conversationId = typeof id === 'string' ? id.trim() : '';
    if (!conversationId || conversationId.length > 200) throw new Error('Invalid conversation id.');
    if (presetId !== null && presetId !== undefined && typeof presetId !== 'string') {
      throw new Error('Invalid preset id.');
    }
    const nextId = typeof presetId === 'string' && presetId.trim() ? presetId.trim() : null;
    if (nextId && nextId.length > 200) throw new Error('Invalid preset id.');

    const conversation = await store.getConversation(conversationId);
    if (!conversation) throw new Error('Conversation not found.');
    if (nextId) {
      const preset = await store.getPromptPreset(nextId);
      if (!preset) throw new Error('Preset not found.');
      if (conversation.connectionId && preset.connectionId !== conversation.connectionId) {
        throw new Error('That preset belongs to a different connection.');
      }
    }
    return store.saveConversation({ ...conversation, presetId: nextId, updatedAt: Date.now() });
  });

  // ---- Prompt presets (US-601) ----
  /**
   * Presets never carry a credential: `validatePromptPreset` keeps only the published
   * fields (dropping any extra `apiKey`-shaped property), redacts token-shaped text, bounds
   * the name and prompt length, and `clampChatParams` re-derives every sampling number from
   * the untrusted payload before the store sees it.
   */
  ipcMain.handle(IPC.presetsList, async (_e, connectionId: unknown) => {
    if (connectionId !== null && connectionId !== undefined && typeof connectionId !== 'string') {
      throw new Error('Invalid connection id.');
    }
    const scope = typeof connectionId === 'string' ? connectionId.trim() : '';
    return store.listPromptPresets(scope || undefined);
  });

  ipcMain.handle(IPC.presetsSave, async (_e, input: unknown) => {
    const preset = validatePromptPreset(input);
    const connection = await store.getConnection(preset.connectionId);
    if (!connection) throw new Error('Connection not found.');
    // Belt and braces: the validator already clamped these, but re-clamping here keeps the
    // guarantee local to the handler that writes.
    return store.savePromptPreset({ ...preset, ...clampChatParams(preset) });
  });

  ipcMain.handle(IPC.presetsDelete, (_e, id: unknown) => {
    const presetId = typeof id === 'string' ? id.trim() : '';
    if (!presetId || presetId.length > 200) throw new Error('Invalid preset id.');
    return store.deletePromptPreset(presetId);
  });

  // ---- Checkpoint summaries (US-1303) ----

  function conversationIdArg(input: unknown): string {
    const id = typeof input === 'string' ? input.trim() : '';
    if (!id || id.length > 200) throw new Error('Invalid conversation id.');
    return id;
  }

  ipcMain.handle(IPC.checkpointsList, (_e, id: unknown) =>
    store.listCheckpoints(conversationIdArg(id))
  );

  /**
   * Summarizes any closed segments that do not have a checkpoint yet.
   *
   * No model call is made here: the first release uses the deterministic truncation
   * summarizer, which is also the documented fallback path. Raw messages are never modified
   * — a checkpoint is only ever an additional, provenance-carrying record of a range that
   * still exists verbatim in `messages`.
   */
  ipcMain.handle(IPC.checkpointsRefresh, async (_e, id: unknown) => {
    const conversationId = conversationIdArg(id);
    const conversation = await store.getConversation(conversationId);
    if (!conversation) throw new Error('Conversation not found.');
    const segments = selectCheckpointSegments(store.listConversationMessages(conversationId), {
      existing: store.listCheckpoints(conversationId)
    });
    for (const segment of segments) {
      const checkpoint = await summarizeSegment({
        conversationId,
        segment,
        createId: () => randomUUID()
      });
      store.saveCheckpoint(checkpoint);
    }
    return store.listCheckpoints(conversationId);
  });

  // ---- Durable facts, decisions, and corrections (US-1304) ----

  ipcMain.handle(IPC.durableContextList, (_e, id: unknown) =>
    store.listDurableContext(conversationIdArg(id))
  );

  ipcMain.handle(IPC.durableContextSave, (_e, input: unknown) =>
    store.saveDurableContextItem(validateDurableContextDraft(input))
  );

  // ---- Context diagnostics (US-1305) ----

  /**
   * Explains how context was selected for a run. Everything returned is derived from the
   * persisted snapshots, which hold item ids and token counts only, so a diagnostic can
   * never surface prompt text, memory content, or a credential value.
   */
  ipcMain.handle(IPC.contextDiagnostics, (_e, runId: unknown) => {
    const id = typeof runId === 'string' ? runId.trim() : '';
    if (!id || id.length > 200) throw new Error('Invalid run id.');
    return diagnoseRunContext(id, store.listContextSnapshots(id));
  });

  // ---- MCP servers ----
  function mcpServerId(input: unknown): string {
    const id = typeof input === 'string' ? input.trim() : '';
    if (!id || id.length > 200) throw new Error('Invalid MCP server id.');
    return id;
  }

  /** Reflect the vault's actual state onto the record; the renderer never asserts it. */
  async function withVaultState(server: McpServer): Promise<McpServer> {
    if (!server.auth) return server;
    return {
      ...server,
      auth: { ...server.auth, hasSecret: await vault.hasSecret(mcpSecretKey(server.id)) }
    };
  }

  /**
   * Mirror a credential change onto the persisted record and drop any pooled session. The
   * secret value is deliberately absent from the session fingerprint, so rotating it would
   * otherwise keep serving the old connection until the idle timer fired.
   */
  async function persistMcpSecretState(serverId: string, hasSecret: boolean): Promise<McpServer[]> {
    mcpHub.invalidate(serverId);
    const servers = await store.listMcpServers();
    const server = servers.find((candidate) => candidate.id === serverId);
    if (!server?.auth) return servers;
    return store.saveMcpServer({
      ...server,
      auth: { ...server.auth, hasSecret },
      updatedAt: Date.now()
    });
  }

  ipcMain.handle(IPC.mcpServersList, () => store.listMcpServers());

  ipcMain.handle(IPC.mcpServersSave, async (_e, input: unknown) => {
    const id =
      typeof (input as { id?: unknown })?.id === 'string' ? (input as { id: string }).id : '';
    const existing = id ? (await store.listMcpServers()).find((item) => item.id === id) : undefined;
    const validated = validateMcpServer(input, existing);
    // Older builds kept a bearer token or API key in the plaintext header map. Move it into
    // the encrypted vault on the next save so no credential value stays in mcp-servers.json.
    const legacy = extractLegacyCredential(validated);
    if (legacy) await vault.setSecret(mcpSecretKey(validated.id), legacy.secret);
    const server = await withVaultState(legacy?.server ?? validated);
    mcpHub.invalidate(server.id);
    return store.saveMcpServer(server);
  });

  ipcMain.handle(IPC.mcpServersDelete, async (_e, input: unknown) => {
    const id = mcpServerId(input);
    await vault.clearSecret(mcpSecretKey(id));
    mcpHub.invalidate(id);
    return store.deleteMcpServer(id);
  });

  ipcMain.handle(IPC.mcpServersTest, async (_e, input: unknown) => {
    const server = validateMcpServer(input);
    // The credential is read here and handed straight to the transport; it is never echoed
    // back in the result and never written to the server record.
    const result = await testMcpServer(server, await vault.getSecret(mcpSecretKey(server.id)));
    // Persist the discovery snapshot with an explicit expiry so descriptions and schemas
    // survive a restart. Best effort: a failed write must not fail the connectivity report.
    if (result.ok && result.toolDetails?.length) {
      await store
        .saveMcpToolCatalog(toToolCatalog(server, result.toolDetails))
        .catch(() => undefined);
    }
    return result;
  });

  ipcMain.handle(IPC.mcpServersSetSecret, async (_e, input: unknown, secret: unknown) => {
    const id = mcpServerId(input);
    const value = typeof secret === 'string' ? secret.trim() : '';
    if (!value) throw new Error('Secret cannot be empty.');
    if (value.length > 8_000) throw new Error('Secret is too long.');
    await vault.setSecret(mcpSecretKey(id), value);
    return persistMcpSecretState(id, true);
  });

  ipcMain.handle(IPC.mcpServersClearSecret, async (_e, input: unknown) => {
    const id = mcpServerId(input);
    await vault.clearSecret(mcpSecretKey(id));
    return persistMcpSecretState(id, false);
  });

  /**
   * Interactive OAuth 2.1 sign-in for one HTTP MCP server (US-1401).
   *
   * The whole flow runs in the main process: the renderer asks for it and is told the
   * outcome, but never sees a code, a token or the loopback port. The browser that opens is
   * the user's own, so they can read the address bar and see who is asking for consent.
   *
   * Endpoints are written here from what discovery returned rather than from the payload,
   * and the tokens go straight into the vault slot this server already uses.
   */
  ipcMain.handle(IPC.mcpServersAuthorize, async (_e, input: unknown): Promise<McpAuthResult> => {
    const id = mcpServerId(input);
    const server = (await store.listMcpServers()).find((item) => item.id === id);
    if (!server) throw new Error('MCP server not found.');
    if (server.auth?.type !== 'oauth') {
      throw new Error('Set Authentication to "Sign in with OAuth 2.1" before signing in.');
    }
    try {
      const result = await authorizeMcpServer(server, {
        openExternal: (url) => shell.openExternal(url),
        clientName: 'Agent Control Panel'
      });
      await vault.setSecret(mcpSecretKey(id), serializeTokens(result.tokens));
      mcpHub.invalidate(id);
      const now = Date.now();
      const saved = await store.saveMcpServer({
        ...server,
        auth: {
          ...server.auth,
          hasSecret: true,
          issuer: result.issuer.issuer,
          clientId: result.clientId,
          authorizationEndpoint: result.issuer.authorizationEndpoint,
          tokenEndpoint: result.issuer.tokenEndpoint,
          ...(result.tokens.scope ? { scope: result.tokens.scope } : {}),
          ...(result.tokens.expiresAt ? { expiresAt: result.tokens.expiresAt } : {}),
          authorizedAt: now
        },
        updatedAt: now
      });
      return {
        ok: true,
        message: `Signed in to ${result.issuer.issuer}. Tokens are held in the encrypted vault.`,
        servers: saved
      };
    } catch (error) {
      // A failed or abandoned sign-in changes nothing: no partial credential is stored, and
      // the message is already written to be shown verbatim.
      return {
        ok: false,
        message: redact((error as Error).message).slice(0, 600),
        servers: await store.listMcpServers()
      };
    }
  });

  /**
   * Persisted discovery snapshots (US-1402). An expired snapshot is withheld rather than
   * served, so the page can never present a stale schema as the server's current contract.
   */
  ipcMain.handle(IPC.mcpServersCatalog, async (_e, input: unknown): Promise<McpToolCatalog[]> => {
    const now = Date.now();
    if (input === undefined || input === null || input === '') {
      return (await store.listMcpToolCatalogs()).filter(
        (catalog) => !isCatalogExpired(catalog, now)
      );
    }
    const catalog = await store.getMcpToolCatalog(mcpServerId(input));
    return catalog && !isCatalogExpired(catalog, now) ? [catalog] : [];
  });

  // ---- Agents ----
  ipcMain.handle(IPC.agentsList, () => store.listAgents());
  ipcMain.handle(IPC.agentsGet, (_e, id: string) => store.getAgent(id));
  ipcMain.handle(IPC.agentsSave, (_e, input: unknown) => store.saveAgent(validateAgent(input)));
  ipcMain.handle(IPC.agentsDelete, (_e, id: string) => {
    if (runService.listActive().some((run) => run.agentId === id)) {
      throw new Error('Stop the active agent run before archiving this agent.');
    }
    return store.deleteAgent(id);
  });

  // ---- Skills library ----
  ipcMain.handle(IPC.skillsList, () => store.listSkills());
  ipcMain.handle(IPC.skillsImport, async () => {
    const options: OpenDialogOptions = {
      title: 'Import skill Markdown',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
    };
    const window = getWindow();
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled) return store.listSkills();
    for (const filePath of result.filePaths) {
      const stat = await fs.stat(filePath);
      if (stat.size > 100_000)
        throw new Error(`${basename(filePath)} exceeds the 100 KB skill limit.`);
      if (!['.md', '.markdown'].includes(extname(filePath).toLocaleLowerCase())) {
        throw new Error('Skills must be Markdown files.');
      }
      const instructions = await fs.readFile(filePath, 'utf8');
      const parsed = parseSkill(instructions, basename(filePath));
      const existing = (await store.listSkills()).find((skill) => skill.id === parsed.id);
      const now = Date.now();
      await store.saveSkill({
        ...parsed,
        instructions,
        sourceFile: basename(filePath),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      });
    }
    return store.listSkills();
  });
  ipcMain.handle(IPC.skillsDelete, async (_e, id: string) => {
    const agents = await store.listAgents();
    for (const agent of agents.filter((item) => item.skills.includes(id))) {
      const hydrated = await store.getAgent(agent.id);
      if (hydrated) {
        await store.saveAgent({
          ...hydrated,
          skills: hydrated.skills.filter((skill) => skill !== id)
        });
      }
    }
    return store.deleteSkill(id);
  });

  // ---- Human-owned llm-wiki ----
  ipcMain.handle(IPC.llmWikiStatus, async () => {
    const settings = await store.getSettings();
    return llmWiki.status(settings.llmWikiPath);
  });
  ipcMain.handle(IPC.llmWikiReferenceFound, async () => {
    const settings = await store.getSettings();
    const status = await llmWiki.status(null);
    if (status.state !== 'found' || !status.path)
      throw new Error('No existing llm-wiki vault was found.');
    await store.setSettings({ ...settings, llmWikiPath: status.path });
    return llmWiki.status(status.path);
  });
  ipcMain.handle(IPC.llmWikiChoose, async () => {
    const options: OpenDialogOptions = {
      title: 'Choose human llm-wiki vault',
      properties: ['openDirectory']
    };
    const window = getWindow();
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) {
      return llmWiki.status((await store.getSettings()).llmWikiPath);
    }
    const status = await llmWiki.inspect(result.filePaths[0]);
    if (status.state !== 'ready' || !status.path) throw new Error(status.message);
    await store.setSettings({ ...(await store.getSettings()), llmWikiPath: status.path });
    return status;
  });
  ipcMain.handle(IPC.llmWikiCreate, async () => {
    const options: OpenDialogOptions = {
      title: 'Choose where to create LLM-Vault',
      properties: ['openDirectory', 'createDirectory']
    };
    const window = getWindow();
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) {
      return llmWiki.status((await store.getSettings()).llmWikiPath);
    }
    const status = await llmWiki.create(result.filePaths[0]);
    if (!status.path) throw new Error(status.message);
    await store.setSettings({ ...(await store.getSettings()), llmWikiPath: status.path });
    return status;
  });
  ipcMain.handle(IPC.llmWikiRemove, async () => {
    await store.setSettings({ ...(await store.getSettings()), llmWikiPath: null });
    return llmWiki.status(null);
  });

  // ---- Managed memory ----
  ipcMain.handle(IPC.memoryList, () => memory.list());
  ipcMain.handle(IPC.memoryWrite, (_e, command: MemoryWriteCommand) => memory.write(command));
  ipcMain.handle(IPC.memorySearch, (_e, query: string, limit?: number) => {
    if (typeof query !== 'string' || query.length > 10_000)
      throw new Error('Invalid memory search.');
    return memory.search(query, limit);
  });
  ipcMain.handle(IPC.memoryHealth, () => memory.health());
  ipcMain.handle(IPC.memoryCompressPropose, (_event, agentId: string) =>
    memory.proposeCompression(agentId)
  );
  ipcMain.handle(IPC.memoryCompressApply, (_event, proposalId: string) =>
    memory.applyCompression(proposalId)
  );

  // ---- Tasks ----
  ipcMain.handle(IPC.tasksList, () => store.listTasks());
  ipcMain.handle(IPC.tasksSave, (_e, input: unknown) => store.saveTask(validateTask(input)));
  ipcMain.handle(IPC.tasksDelete, (_e, id: string) => store.deleteTask(id));
  ipcMain.handle(
    IPC.tasksMove,
    (
      _e,
      id: string,
      target: { status: TaskStatus; projectId?: string | null; swimlaneId?: string | null }
    ) => store.moveTask(id, target)
  );
  ipcMain.handle(IPC.projectsList, () => store.listProjects());
  ipcMain.handle(IPC.projectsSave, (_e, input: unknown) =>
    store.saveProject(validateProject(input))
  );
  ipcMain.handle(IPC.projectsDelete, (_e, id: string) => store.deleteProject(id));
  ipcMain.handle(IPC.swimlanesList, () => store.listSwimlanes());
  ipcMain.handle(IPC.swimlanesSave, (_e, input: unknown) =>
    store.saveSwimlane(validateSwimlane(input))
  );
  ipcMain.handle(IPC.swimlanesDelete, (_e, id: string) => store.deleteSwimlane(id));
  ipcMain.handle(IPC.tasksStart, async (_e, taskId: string) => {
    const task = await store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (!task.agentId) throw new Error('Assign an agent before starting work.');
    const agent = await store.getAgent(task.agentId);
    if (!agent) throw new Error('Assigned agent not found.');
    if (!agent.connectionId || !agent.model)
      throw new Error('Configure the assigned agent model first.');

    let conversationId = task.conversationId;
    if (!conversationId) {
      conversationId = randomUUID();
      const now = Date.now();
      await store.saveConversation({
        id: conversationId,
        title: task.title,
        connectionId: agent.connectionId,
        model: agent.model,
        messages: [],
        createdAt: now,
        updatedAt: now
      });
    }
    const pending: AgentTask = {
      ...task,
      status: 'in-progress',
      conversationId,
      currentRunId: null,
      lastError: null,
      updatedAt: Date.now()
    };
    await store.saveTask(pending);
    const run = await runService.start({
      conversationId,
      agentId: agent.id,
      userContent: `Complete this task and return a review-ready result.\n\nTitle: ${task.title}\n\nDescription:\n${task.description || 'No additional description.'}`,
      idempotencyKey: `task-${task.id}-${randomUUID()}`
    });
    const latest = await store.getTask(task.id);
    if (!latest || latest.status !== 'in-progress') return { task: latest ?? pending, run };
    const updated = { ...latest, currentRunId: run.id, updatedAt: Date.now() };
    await store.saveTask(updated);
    return { task: updated, run };
  });

  // ---- Tool policy and approvals ----
  /**
   * The renderer is a client, not a trusted caller, so an authorization request and an
   * approval decision are both validated here before they can reach the policy broker.
   * Anything unrecognised is rejected rather than defaulted, so a malformed payload can
   * never widen what an approval covers.
   */
  function validateToolActionRequest(input: unknown): ToolActionRequest {
    if (!input || typeof input !== 'object') throw new Error('Invalid tool action payload.');
    const value = input as Partial<ToolActionRequest>;
    const sideEffects: ToolSideEffect[] = ['none', 'local-write', 'external'];
    const agentId = typeof value.agentId === 'string' ? value.agentId.trim() : '';
    const toolId = typeof value.toolId === 'string' ? value.toolId.trim() : '';
    if (!agentId || agentId.length > 200) throw new Error('A tool action agent id is required.');
    if (!toolId || toolId.length > 200) throw new Error('A tool action tool id is required.');
    if (!value.sideEffect || !sideEffects.includes(value.sideEffect)) {
      throw new Error('Invalid tool side effect.');
    }
    const rawArguments = value.arguments;
    if (
      rawArguments !== undefined &&
      (!rawArguments || typeof rawArguments !== 'object' || Array.isArray(rawArguments))
    ) {
      throw new Error('Tool arguments must be an object.');
    }
    const target = typeof value.target === 'string' ? value.target.trim() : '';
    if (target.length > 400) throw new Error('Invalid tool action target.');
    const runId = typeof value.runId === 'string' ? value.runId.trim() : '';
    if (runId.length > 200) throw new Error('Invalid tool action run id.');
    const args = (rawArguments ?? {}) as Record<string, unknown>;
    // No schema is known here, so this only enforces the serializable/size bounds every
    // audited argument set must satisfy before it is hashed and persisted.
    const validation = validateToolArguments(undefined, args);
    if (!validation.ok) throw new Error(validation.errors[0]);
    return {
      agentId,
      toolId,
      sideEffect: value.sideEffect,
      arguments: args,
      ...(target ? { target } : {}),
      ...(runId ? { runId } : {}),
      // The renderer may ask for the gate but can never waive it.
      ...(value.requireApproval === true ? { requireApproval: true } : {})
    };
  }

  ipcMain.handle(IPC.toolActionsList, () => store.listToolActions());
  ipcMain.handle(IPC.toolActionsAuthorize, (_event, request: unknown) =>
    toolPolicy.authorize(validateToolActionRequest(request))
  );
  /**
   * Captured tool evidence, read-only (US-1403).
   *
   * The store already drops expired records, so this can never hand back evidence past its
   * 24-hour life. The content is third-party data that was sanitized and redacted when it
   * was captured; it is display and model input only, and nothing here re-runs a tool.
   */
  ipcMain.handle(IPC.toolEvidenceList, (_event, runId: unknown): Promise<ToolEvidence[]> => {
    if (runId === undefined || runId === null) return store.listToolEvidence();
    if (typeof runId !== 'string' || !runId.trim() || runId.length > 200) {
      throw new Error('Invalid run id.');
    }
    return store.listToolEvidence(runId.trim());
  });
  ipcMain.handle(IPC.approvalsList, () => store.listApprovals());
  ipcMain.handle(IPC.approvalsDecide, (_event, approvalId: unknown, approved: unknown) => {
    if (typeof approvalId !== 'string' || !approvalId.trim() || approvalId.length > 200) {
      throw new Error('Invalid approval id.');
    }
    if (typeof approved !== 'boolean') throw new Error('An approval decision must be explicit.');
    return toolPolicy.decide(approvalId.trim(), approved);
  });

  // ---- Local data explorer (read-only; vault is deliberately excluded) ----
  ipcMain.handle(IPC.localDataQuery, (_e, query: LocalDataQuery): Promise<LocalDataResult> =>
    store.queryLocalData(query)
  );

  // ---- Image attachments (US-801) ----
  /**
   * The only thing the renderer may say about an attachment is how many it already holds,
   * so the per-message cap is enforced here rather than trusted from the UI. A path is
   * never accepted: it always comes from the Electron dialog the user just answered.
   */
  function validateAttachedCount(input: unknown, max: number): number {
    if (input === undefined || input === null) return 0;
    if (typeof input !== 'number' || !Number.isInteger(input) || input < 0 || input > max) {
      throw new Error('Invalid attachment count.');
    }
    return input;
  }

  ipcMain.handle(IPC.imagesAttach, async (_e, attached: unknown): Promise<ChatImage[]> => {
    const remaining =
      IMAGE_LIMITS.maxPerMessage - validateAttachedCount(attached, IMAGE_LIMITS.maxPerMessage);
    if (remaining <= 0) {
      throw new Error(`Attach at most ${IMAGE_LIMITS.maxPerMessage} images to one message.`);
    }
    const options: OpenDialogOptions = {
      title: 'Attach images',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }]
    };
    const window = getWindow();
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return [];
    if (result.filePaths.length > remaining) {
      throw new Error(`Attach at most ${IMAGE_LIMITS.maxPerMessage} images to one message.`);
    }
    const read: ChatImage[] = [];
    for (const filePath of result.filePaths) {
      // The extension filter above is a convenience only; the format is decided by the
      // magic bytes inside readImageAttachment.
      read.push(await readImageAttachment(filePath));
    }
    // Run the same normalisation the run command uses, so the per-request byte ceiling is
    // enforced by one implementation instead of two.
    return normalizeImages(read);
  });

  // ---- Document attachments ----
  /**
   * Same shape as the image dialog, and the same rule: the renderer may only say how many
   * files it already holds, never a path. The extension filter is a convenience; whether a
   * file is text at all is decided by decoding it in `readFileAttachment`.
   */
  ipcMain.handle(IPC.filesAttach, async (_e, attached: unknown): Promise<ChatFile[]> => {
    const remaining =
      FILE_LIMITS.maxPerMessage - validateAttachedCount(attached, FILE_LIMITS.maxPerMessage);
    if (remaining <= 0) {
      throw new Error(`Attach at most ${FILE_LIMITS.maxPerMessage} files to one message.`);
    }
    const options: OpenDialogOptions = {
      title: 'Attach files',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Text and code',
          extensions: [
            'txt',
            'md',
            'markdown',
            'rst',
            'log',
            'csv',
            'tsv',
            'json',
            'jsonl',
            'yaml',
            'yml',
            'toml',
            'ini',
            'xml',
            'html',
            'css',
            'js',
            'jsx',
            'ts',
            'tsx',
            'py',
            'rb',
            'go',
            'rs',
            'java',
            'kt',
            'swift',
            'c',
            'h',
            'cpp',
            'cs',
            'php',
            'sh',
            'sql'
          ]
        },
        { name: 'All files', extensions: ['*'] }
      ]
    };
    const window = getWindow();
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return [];
    if (result.filePaths.length > remaining) {
      throw new Error(`Attach at most ${FILE_LIMITS.maxPerMessage} files to one message.`);
    }
    const read: ChatFile[] = [];
    for (const filePath of result.filePaths) {
      read.push(await readFileAttachment(filePath));
    }
    // Same normalisation the run command uses, so the per-request ceiling has one owner.
    return normalizeFiles(read);
  });

  // ---- Spoken input (US-1501) ----
  /**
   * Turns one recorded dictation turn into text.
   *
   * Every gate is re-decided here, never trusted from the renderer: the feature must be on,
   * the connection must be one that can transcribe, and when its endpoint is not this
   * machine the separate "send audio off the device" consent must be present. A refusal
   * names the next step instead of silently doing nothing, and the transcript comes back
   * redacted and bounded so a spoken credential never reaches the composer or the store.
   */
  ipcMain.handle(IPC.voiceTranscribe, async (_e, input: unknown): Promise<VoiceTranscript> => {
    const request = validateTranscriptionRequest(input);
    const settings = await store.getSettings();
    const connection = await store.getConnection(request.connectionId);
    const support = checkTranscriptionSupport({
      enabled: settings.voiceInputEnabled,
      providerType: connection?.providerType ?? null,
      connectionName: connection?.label ?? null,
      baseUrl: connection?.baseUrl ?? null,
      model: request.model,
      allowRemoteAudio: settings.voiceRemoteAudioAllowed
    });
    if (!connection) {
      return { ok: false, text: '', message: 'That transcription connection no longer exists.' };
    }
    if (!support.ok) return { ok: false, text: '', message: support.message };

    const provider = getProvider(connection.providerType);
    if (!provider.transcribe) {
      return {
        ok: false,
        text: '',
        message: `${connection.label} cannot turn speech into text. Choose an OpenAI-compatible connection in Settings → Voice.`
      };
    }
    const ctx: ProviderContext = {
      baseUrl: connection.baseUrl,
      apiKey: connection.hasKey ? await vault.getSecret(connection.id) : null
    };
    const controller = new AbortController();
    try {
      const raw = await provider.transcribe(
        ctx,
        request.model,
        {
          mediaType: request.mediaType,
          fileName: `dictation.${audioFileExtension(request.mediaType)}`,
          bytes: Buffer.from(request.data, 'base64')
        },
        controller.signal
      );
      const text = boundTranscript(raw);
      if (!text) {
        return { ok: false, text: '', message: 'Nothing was recognised in that recording.' };
      }
      return { ok: true, text, message: support.message };
    } catch (err) {
      // The reason is redacted and bounded: an endpoint error can echo a URL or a header.
      const reason = redact((err as Error).message ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
      return {
        ok: false,
        text: '',
        message: reason ? `Transcription failed. ${reason}` : 'Transcription failed.'
      };
    }
  });

  // ---- Spoken replies on an on-device synthesiser (US-1502) ----
  /**
   * Turns one passage of a reply into audio.
   *
   * Synthesis sends reply TEXT to the endpoint, so the gate is stricter than dictation's:
   * `checkSynthesisSupport` refuses anything that is not demonstrably a server on this
   * machine, and there is no consent that unlocks a remote one. The decision is made here,
   * never trusted from the renderer, and a refusal names the next step.
   */
  ipcMain.handle(IPC.voiceSpeak, async (_e, input: unknown): Promise<VoiceSpeech> => {
    const request = validateSynthesisRequest(input);
    const settings = await store.getSettings();
    const connection = settings.speechConnectionId
      ? await store.getConnection(settings.speechConnectionId)
      : null;
    const support = checkSynthesisSupport({
      engine: settings.speechEngine,
      providerType: connection?.providerType ?? null,
      connectionName: connection?.label ?? null,
      baseUrl: connection?.baseUrl ?? null,
      model: settings.speechModel
    });
    if (settings.speechConnectionId && !connection) {
      return {
        ok: false,
        mediaType: '',
        data: '',
        message: 'That speech connection no longer exists.'
      };
    }
    if (!support.ok || !connection || !settings.speechModel) {
      return { ok: false, mediaType: '', data: '', message: support.message };
    }

    const provider = getProvider(connection.providerType);
    if (!provider.synthesize) {
      return {
        ok: false,
        mediaType: '',
        data: '',
        message: `${connection.label} cannot turn text into speech. Choose an OpenAI-compatible connection in Settings → Voice.`
      };
    }
    const ctx: ProviderContext = {
      baseUrl: connection.baseUrl,
      apiKey: connection.hasKey ? await vault.getSecret(connection.id) : null
    };
    const controller = new AbortController();
    try {
      const audio = await provider.synthesize(
        ctx,
        settings.speechModel!,
        request.text,
        request.voice,
        controller.signal
      );
      return {
        ok: true,
        mediaType: audio.mediaType,
        data: Buffer.from(audio.bytes).toString('base64'),
        message: support.message
      };
    } catch (err) {
      // Redacted and bounded for the same reason as transcription: an endpoint error can
      // echo a URL or a header back.
      const reason = redact((err as Error).message ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
      return {
        ok: false,
        mediaType: '',
        data: '',
        message: reason ? `Speech failed. ${reason}` : 'Speech failed.'
      };
    }
  });

  // ---- In-app updates (US-1002) ----
  const updateService = new UpdateService({
    getPolicy: async () =>
      resolveUpdatePolicy({
        isPackaged,
        optedIn: (await store.getSettings()).autoUpdateEnabled,
        feedUrl: process.env[UPDATE_FEED_ENV]
      }),
    // Imported lazily so a build without the module still starts, and so the updater is
    // only ever constructed after a policy has allowed the check.
    loadUpdater: async () => {
      const mod = (await import('electron-updater')) as unknown as {
        autoUpdater?: AutoUpdaterLike;
        default?: { autoUpdater?: AutoUpdaterLike };
      };
      const updater = mod.autoUpdater ?? mod.default?.autoUpdater;
      if (!updater) throw new Error('The updater module is unavailable in this build.');
      return updater;
    },
    onStatus: (status) => send(IPC.updateStatusEvent, status)
  });

  ipcMain.handle(IPC.updatesStatus, () => updateService.getStatus());
  ipcMain.handle(IPC.updatesCheck, () => updateService.check());
  ipcMain.handle(IPC.updatesRestart, () => updateService.restartAndInstall());

  // ---- Settings ----
  /**
   * The renderer may propose preferences, never authority. `llmWikiPath` is owned by the
   * llm-wiki handlers and is dropped here; `autoUpdateEnabled` and every voice consent must
   * be an explicit boolean so a truthy string can never opt a user into remote code
   * delivery (US-1002), into being listened to, or into uploading audio (US-1501/US-1502).
   */
  function validateSettingsPatch(input: unknown): Partial<AppSettings> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid settings payload.');
    }
    const patch: Partial<AppSettings> = { ...(input as Partial<AppSettings>) };
    delete patch.llmWikiPath;
    if (patch.autoUpdateEnabled !== undefined && typeof patch.autoUpdateEnabled !== 'boolean') {
      throw new Error('Automatic updates must be turned on or off explicitly.');
    }
    if (patch.experimentalCopilot !== undefined && typeof patch.experimentalCopilot !== 'boolean') {
      throw new Error('The experimental Copilot backend must be turned on or off explicitly.');
    }
    const consents = [
      ['speakRepliesEnabled', 'Reading replies aloud'],
      ['voiceInputEnabled', 'Speaking to an agent'],
      ['voiceRemoteAudioAllowed', 'Sending audio off this machine'],
      ['backgroundSchedulesEnabled', 'Running schedules in the background']
    ] as const;
    for (const [key, label] of consents) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
        throw new Error(`${label} must be turned on or off explicitly.`);
      }
    }
    if (patch.speechRate !== undefined) {
      if (typeof patch.speechRate !== 'number' || !Number.isFinite(patch.speechRate)) {
        throw new Error(
          `A speaking rate must be a number between ${SPEECH_RATE.min} and ${SPEECH_RATE.max}.`
        );
      }
      patch.speechRate = clampSpeechRate(patch.speechRate);
    }
    for (const key of [
      'speechVoiceUri',
      'speechLang',
      'speechConnectionId',
      'speechModel',
      'voiceConnectionId',
      'voiceModel'
    ] as const) {
      const value = patch[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string' || value.length > 200) {
        throw new Error('Invalid voice setting.');
      }
      patch[key] = value.trim() || null;
    }
    if (patch.speechEngine !== undefined && !SPEECH_ENGINES.includes(patch.speechEngine)) {
      throw new Error('Unsupported speech engine.');
    }
    if (patch.onboardingCompletedAt !== undefined && patch.onboardingCompletedAt !== null) {
      if (
        typeof patch.onboardingCompletedAt !== 'number' ||
        !Number.isFinite(patch.onboardingCompletedAt)
      ) {
        throw new Error('Onboarding completion must be a timestamp, or null to re-run setup.');
      }
    }
    return patch;
  }

  ipcMain.handle(IPC.settingsGet, () => store.getSettings());
  ipcMain.handle(IPC.settingsSet, async (_e, patch: unknown) => {
    const settings = await store.setSettings(validateSettingsPatch(patch));
    // The saved value is what is applied, never the patch: a rejected or clamped field must
    // not take effect at process level (US-1603).
    onSettingsChanged?.(settings);
    return settings;
  });

  // ---- GitHub device flow ----
  ipcMain.handle(
    IPC.githubStartDeviceFlow,
    async (_e, connectionId: string, scope?: string): Promise<DeviceFlowResult> => {
      try {
        const conn = await store.getConnection(connectionId);
        if (!conn) return { ok: false, stored: false, message: 'Connection not found.' };
        const settings = await store.getSettings();

        deviceFlow = startDeviceFlow({
          clientId: settings.githubClientId,
          scope: scope ?? 'read:user',
          onCode: (code) => send(IPC.githubDeviceCode, code)
        });

        const token = await deviceFlow.promise;
        deviceFlow = null;
        await vault.setSecret(connectionId, token);
        await store.upsertConnection({ ...conn, hasKey: true, updatedAt: Date.now() });
        return { ok: true, stored: true, message: 'Signed in with GitHub.' };
      } catch (err) {
        deviceFlow = null;
        return { ok: false, stored: false, message: (err as Error).message };
      }
    }
  );

  ipcMain.handle(IPC.githubCancelDeviceFlow, () => {
    deviceFlow?.cancel();
    deviceFlow = null;
    return { ok: true };
  });

  // ---- Shell ----
  ipcMain.handle(IPC.openExternal, (_e, url: string) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { ok: true };
  });

  return { runService, mcpHub, updateService };
}
