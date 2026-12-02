import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '@shared/ipc';
import type {
  ChatChunkPayload,
  ChatDonePayload,
  ChatErrorPayload,
  DeviceCodePayload,
  DeviceFlowResult,
  RunEventPayload,
  TraceUpdatePayload,
  UpdateStatusPayload
} from '@shared/ipc';
import type {
  AgentTask,
  Approval,
  AgentSchedule,
  AgentPipeline,
  ApiTrace,
  AppSettings,
  ChatFile,
  ChatImage,
  ChatRequest,
  ConnectionConfig,
  ContextRunDiagnostic,
  Conversation,
  ConversationCheckpoint,
  ConversationExportFormat,
  ConversationExportResult,
  ConversationSearchHit,
  DurableContextItem,
  LocalDataQuery,
  LocalDataResult,
  LlmWikiStatus,
  McpAuthResult,
  McpServer,
  McpTestResult,
  McpToolCatalog,
  MemoryDocument,
  MemoryCompressionProposal,
  MemoryHealth,
  MemorySearchResult,
  MemoryWriteCommand,
  ModelInfo,
  Project,
  PromptPreset,
  RunView,
  PipelineExecution,
  RunArtifact,
  SchedulePreview,
  SkillDefinition,
  Swimlane,
  ToolAction,
  ToolActionRequest,
  ToolEvidence,
  StartRunCommand,
  TestResult,
  UpdateStatus,
  VaultStatus,
  VoiceSpeech,
  VoiceTranscript,
  AgentConfig
} from '@shared/types';

type Unsubscribe = () => void;

function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_e: unknown, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener as never);
  return () => ipcRenderer.removeListener(channel, listener as never);
}

const api = {
  vault: {
    status: (): Promise<VaultStatus> => ipcRenderer.invoke(IPC.vaultStatus)
  },
  connections: {
    list: (): Promise<ConnectionConfig[]> => ipcRenderer.invoke(IPC.connectionsList),
    upsert: (conn: ConnectionConfig): Promise<ConnectionConfig[]> =>
      ipcRenderer.invoke(IPC.connectionsUpsert, conn),
    remove: (id: string): Promise<ConnectionConfig[]> =>
      ipcRenderer.invoke(IPC.connectionsRemove, id),
    test: (id: string): Promise<TestResult> => ipcRenderer.invoke(IPC.connectionsTest, id)
  },
  mcpServers: {
    list: (): Promise<McpServer[]> => ipcRenderer.invoke(IPC.mcpServersList),
    save: (server: McpServer): Promise<McpServer[]> =>
      ipcRenderer.invoke(IPC.mcpServersSave, server),
    delete: (id: string): Promise<McpServer[]> => ipcRenderer.invoke(IPC.mcpServersDelete, id),
    test: (server: McpServer): Promise<McpTestResult> =>
      ipcRenderer.invoke(IPC.mcpServersTest, server),
    setSecret: (id: string, secret: string): Promise<McpServer[]> =>
      ipcRenderer.invoke(IPC.mcpServersSetSecret, id, secret),
    clearSecret: (id: string): Promise<McpServer[]> =>
      ipcRenderer.invoke(IPC.mcpServersClearSecret, id),
    /**
     * Runs the interactive OAuth 2.1 sign-in in the main process (US-1401). The renderer
     * never sees the authorization code, the tokens or the loopback port.
     */
    authorize: (id: string): Promise<McpAuthResult> =>
      ipcRenderer.invoke(IPC.mcpServersAuthorize, id),
    catalog: (id?: string): Promise<McpToolCatalog[]> =>
      ipcRenderer.invoke(IPC.mcpServersCatalog, id)
  },
  secrets: {
    set: (id: string, secret: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.secretsSet, id, secret),
    clear: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.secretsClear, id),
    has: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.secretsHas, id)
  },
  models: {
    list: (id: string): Promise<ModelInfo[]> => ipcRenderer.invoke(IPC.modelsList, id)
  },
  images: {
    /**
     * Opens the OS file dialog and returns sanitized attachments (US-801). The renderer
     * never supplies a path; `attached` only tells the main process how many images the
     * composer already holds so it can enforce the per-message cap.
     */
    attach: (attached: number): Promise<ChatImage[]> =>
      ipcRenderer.invoke(IPC.imagesAttach, attached)
  },
  files: {
    /**
     * Opens the OS file dialog and returns sanitized document attachments. The renderer
     * never supplies a path; `attached` only tells the main process how many files the
     * composer already holds so it can enforce the per-message cap.
     */
    attach: (attached: number): Promise<ChatFile[]> =>
      ipcRenderer.invoke(IPC.filesAttach, attached)
  },
  voice: {
    /**
     * Sends one recorded dictation turn for transcription (US-1501). The renderer supplies
     * the audio it just captured and nothing else — which connection may receive it, and
     * whether audio may leave the machine at all, are decided in the main process.
     */
    transcribe: (request: {
      connectionId: string;
      model: string;
      mediaType: string;
      data: string;
      byteLength: number;
    }): Promise<VoiceTranscript> => ipcRenderer.invoke(IPC.voiceTranscribe, request),
    /**
     * Sends one passage of a reply to be spoken (US-1502). The renderer supplies text and
     * a voice name; which endpoint may receive it — and that it must be one on this
     * machine — is decided in the main process.
     */
    speak: (request: { text: string; voice: string | null }): Promise<VoiceSpeech> =>
      ipcRenderer.invoke(IPC.voiceSpeak, request)
  },
  updates: {
    status: (): Promise<UpdateStatus> => ipcRenderer.invoke(IPC.updatesStatus),
    check: (): Promise<UpdateStatus> => ipcRenderer.invoke(IPC.updatesCheck),
    restart: (): Promise<UpdateStatus> => ipcRenderer.invoke(IPC.updatesRestart),
    onStatus: (cb: (p: UpdateStatusPayload) => void): Unsubscribe =>
      subscribe(IPC.updateStatusEvent, cb)
  },
  chat: {
    send: (req: ChatRequest): Promise<{ streamId: string }> =>
      ipcRenderer.invoke(IPC.chatSend, req),
    cancel: (streamId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.chatCancel, streamId),
    onChunk: (cb: (p: ChatChunkPayload) => void): Unsubscribe => subscribe(IPC.chatChunk, cb),
    onDone: (cb: (p: ChatDonePayload) => void): Unsubscribe => subscribe(IPC.chatDone, cb),
    onError: (cb: (p: ChatErrorPayload) => void): Unsubscribe => subscribe(IPC.chatError, cb)
  },
  runs: {
    start: (command: StartRunCommand): Promise<RunView> =>
      ipcRenderer.invoke(IPC.runsStart, command),
    cancel: (runId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.runsCancel, runId),
    listActive: (): Promise<RunView[]> => ipcRenderer.invoke(IPC.runsListActive),
    onEvent: (cb: (event: RunEventPayload) => void): Unsubscribe => subscribe(IPC.runEvent, cb)
  },
  traces: {
    list: (): Promise<ApiTrace[]> => ipcRenderer.invoke(IPC.tracesList),
    clear: (): Promise<ApiTrace[]> => ipcRenderer.invoke(IPC.tracesClear),
    clearScope: (scope: { agentId?: string; runId?: string }): Promise<ApiTrace[]> =>
      ipcRenderer.invoke(IPC.tracesClearScope, scope),
    onUpdate: (cb: (p: TraceUpdatePayload) => void): Unsubscribe => subscribe(IPC.traceUpdate, cb)
  },
  conversations: {
    list: (): Promise<Conversation[]> => ipcRenderer.invoke(IPC.conversationsList),
    save: (conv: Conversation): Promise<Conversation[]> =>
      ipcRenderer.invoke(IPC.conversationsSave, conv),
    delete: (id: string): Promise<Conversation[]> =>
      ipcRenderer.invoke(IPC.conversationsDelete, id),
    search: (query: string, limit?: number): Promise<ConversationSearchHit[]> =>
      ipcRenderer.invoke(IPC.conversationsSearch, query, limit),
    export: (id: string, format: ConversationExportFormat): Promise<ConversationExportResult> =>
      ipcRenderer.invoke(IPC.conversationsExport, id, format),
    /** Selects the prompt preset a conversation runs under; `null` clears it (US-601). */
    setPreset: (id: string, presetId: string | null): Promise<Conversation[]> =>
      ipcRenderer.invoke(IPC.conversationsSetPreset, id, presetId)
  },
  presets: {
    list: (connectionId?: string): Promise<PromptPreset[]> =>
      ipcRenderer.invoke(IPC.presetsList, connectionId),
    save: (preset: PromptPreset): Promise<PromptPreset[]> =>
      ipcRenderer.invoke(IPC.presetsSave, preset),
    delete: (id: string): Promise<PromptPreset[]> => ipcRenderer.invoke(IPC.presetsDelete, id)
  },
  /** Provenance-backed checkpoint summaries for closed conversation segments (US-1303). */
  checkpoints: {
    list: (conversationId: string): Promise<ConversationCheckpoint[]> =>
      ipcRenderer.invoke(IPC.checkpointsList, conversationId),
    refresh: (conversationId: string): Promise<ConversationCheckpoint[]> =>
      ipcRenderer.invoke(IPC.checkpointsRefresh, conversationId)
  },
  /** Durable facts, decisions, and corrections for a conversation (US-1304). */
  durableContext: {
    list: (conversationId: string): Promise<DurableContextItem[]> =>
      ipcRenderer.invoke(IPC.durableContextList, conversationId),
    save: (item: DurableContextItem): Promise<DurableContextItem[]> =>
      ipcRenderer.invoke(IPC.durableContextSave, item)
  },
  /** Read-only explanation of how context was selected for a run (US-1305). */
  contextDiagnostics: {
    forRun: (runId: string): Promise<ContextRunDiagnostic> =>
      ipcRenderer.invoke(IPC.contextDiagnostics, runId)
  },
  agents: {
    list: (): Promise<AgentConfig[]> => ipcRenderer.invoke(IPC.agentsList),
    get: (id: string): Promise<AgentConfig | undefined> => ipcRenderer.invoke(IPC.agentsGet, id),
    save: (agent: AgentConfig): Promise<AgentConfig[]> => ipcRenderer.invoke(IPC.agentsSave, agent),
    delete: (id: string): Promise<AgentConfig[]> => ipcRenderer.invoke(IPC.agentsDelete, id)
  },
  skills: {
    list: (): Promise<SkillDefinition[]> => ipcRenderer.invoke(IPC.skillsList),
    import: (): Promise<SkillDefinition[]> => ipcRenderer.invoke(IPC.skillsImport),
    delete: (id: string): Promise<SkillDefinition[]> => ipcRenderer.invoke(IPC.skillsDelete, id)
  },
  llmWiki: {
    status: (): Promise<LlmWikiStatus> => ipcRenderer.invoke(IPC.llmWikiStatus),
    referenceFound: (): Promise<LlmWikiStatus> => ipcRenderer.invoke(IPC.llmWikiReferenceFound),
    choose: (): Promise<LlmWikiStatus> => ipcRenderer.invoke(IPC.llmWikiChoose),
    create: (): Promise<LlmWikiStatus> => ipcRenderer.invoke(IPC.llmWikiCreate),
    remove: (): Promise<LlmWikiStatus> => ipcRenderer.invoke(IPC.llmWikiRemove)
  },
  memory: {
    list: (): Promise<MemoryDocument[]> => ipcRenderer.invoke(IPC.memoryList),
    write: (command: MemoryWriteCommand): Promise<MemoryDocument> =>
      ipcRenderer.invoke(IPC.memoryWrite, command),
    search: (query: string, limit?: number): Promise<MemorySearchResult[]> =>
      ipcRenderer.invoke(IPC.memorySearch, query, limit),
    health: (): Promise<MemoryHealth> => ipcRenderer.invoke(IPC.memoryHealth),
    proposeCompression: (agentId: string): Promise<MemoryCompressionProposal> =>
      ipcRenderer.invoke(IPC.memoryCompressPropose, agentId),
    applyCompression: (proposalId: string): Promise<MemoryDocument> =>
      ipcRenderer.invoke(IPC.memoryCompressApply, proposalId)
  },
  tasks: {
    list: (): Promise<AgentTask[]> => ipcRenderer.invoke(IPC.tasksList),
    save: (task: AgentTask): Promise<AgentTask[]> => ipcRenderer.invoke(IPC.tasksSave, task),
    delete: (id: string): Promise<AgentTask[]> => ipcRenderer.invoke(IPC.tasksDelete, id),
    move: (
      id: string,
      target: { status: AgentTask['status']; projectId?: string | null; swimlaneId?: string | null }
    ): Promise<AgentTask[]> => ipcRenderer.invoke(IPC.tasksMove, id, target),
    start: (id: string): Promise<{ task: AgentTask; run: RunView }> =>
      ipcRenderer.invoke(IPC.tasksStart, id)
  },
  projects: {
    list: (): Promise<Project[]> => ipcRenderer.invoke(IPC.projectsList),
    save: (project: Project): Promise<Project[]> => ipcRenderer.invoke(IPC.projectsSave, project),
    delete: (id: string): Promise<Project[]> => ipcRenderer.invoke(IPC.projectsDelete, id)
  },
  swimlanes: {
    list: (): Promise<Swimlane[]> => ipcRenderer.invoke(IPC.swimlanesList),
    save: (lane: Swimlane): Promise<Swimlane[]> => ipcRenderer.invoke(IPC.swimlanesSave, lane),
    delete: (id: string): Promise<Swimlane[]> => ipcRenderer.invoke(IPC.swimlanesDelete, id)
  },
  schedules: {
    list: (): Promise<AgentSchedule[]> => ipcRenderer.invoke(IPC.schedulesList),
    save: (schedule: AgentSchedule): Promise<AgentSchedule[]> =>
      ipcRenderer.invoke(IPC.schedulesSave, schedule),
    delete: (id: string): Promise<AgentSchedule[]> => ipcRenderer.invoke(IPC.schedulesDelete, id),
    /** Resolves to null when a team heartbeat sweep found nothing worth escalating. */
    runNow: (id: string): Promise<RunView | null> => ipcRenderer.invoke(IPC.schedulesRunNow, id),
    preview: (request: { cron: string; timeZone: string }): Promise<SchedulePreview> =>
      ipcRenderer.invoke(IPC.schedulesPreview, request)
  },
  pipelines: {
    list: (): Promise<AgentPipeline[]> => ipcRenderer.invoke(IPC.pipelinesList),
    save: (pipeline: AgentPipeline): Promise<AgentPipeline[]> =>
      ipcRenderer.invoke(IPC.pipelinesSave, pipeline),
    delete: (id: string): Promise<AgentPipeline[]> => ipcRenderer.invoke(IPC.pipelinesDelete, id),
    start: (id: string, goal: string): Promise<PipelineExecution> =>
      ipcRenderer.invoke(IPC.pipelinesStart, id, goal),
    executions: (): Promise<PipelineExecution[]> => ipcRenderer.invoke(IPC.pipelineExecutionsList),
    artifacts: (): Promise<RunArtifact[]> => ipcRenderer.invoke(IPC.artifactsList)
  },
  toolPolicy: {
    actions: (): Promise<ToolAction[]> => ipcRenderer.invoke(IPC.toolActionsList),
    authorize: (request: ToolActionRequest): Promise<{ action: ToolAction; approval?: Approval }> =>
      ipcRenderer.invoke(IPC.toolActionsAuthorize, request),
    /** Captured tool results, read-only. Optionally scoped to one run (US-1403). */
    evidence: (runId?: string): Promise<ToolEvidence[]> =>
      ipcRenderer.invoke(IPC.toolEvidenceList, runId ?? null),
    approvals: (): Promise<Approval[]> => ipcRenderer.invoke(IPC.approvalsList),
    decide: (approvalId: string, approved: boolean): Promise<Approval> =>
      ipcRenderer.invoke(IPC.approvalsDecide, approvalId, approved)
  },
  localData: {
    query: (query: LocalDataQuery): Promise<LocalDataResult> =>
      ipcRenderer.invoke(IPC.localDataQuery, query)
  },
  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC.settingsSet, patch)
  },
  github: {
    startDeviceFlow: (connectionId: string, scope?: string): Promise<DeviceFlowResult> =>
      ipcRenderer.invoke(IPC.githubStartDeviceFlow, connectionId, scope),
    cancelDeviceFlow: (): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.githubCancelDeviceFlow),
    onDeviceCode: (cb: (p: DeviceCodePayload) => void): Unsubscribe =>
      subscribe(IPC.githubDeviceCode, cb)
  },
  shell: {
    openExternal: (url: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.openExternal, url)
  }
};

export type Api = typeof api;

contextBridge.exposeInMainWorld('api', api);
