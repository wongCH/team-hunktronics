// IPC channel names and streaming payload contracts shared by main + preload + renderer.
import type { ApiTrace, RunEvent, UpdateStatus } from './types';

export const IPC = {
  vaultStatus: 'vault:status',
  connectionsList: 'connections:list',
  connectionsUpsert: 'connections:upsert',
  connectionsRemove: 'connections:remove',
  connectionsTest: 'connections:test',
  mcpServersList: 'mcpServers:list',
  mcpServersSave: 'mcpServers:save',
  mcpServersDelete: 'mcpServers:delete',
  mcpServersTest: 'mcpServers:test',
  mcpServersSetSecret: 'mcpServers:setSecret',
  mcpServersClearSecret: 'mcpServers:clearSecret',
  mcpServersAuthorize: 'mcpServers:authorize',
  mcpServersCatalog: 'mcpServers:catalog',
  secretsSet: 'secrets:set',
  secretsClear: 'secrets:clear',
  secretsHas: 'secrets:has',
  modelsList: 'models:list',
  imagesAttach: 'images:attach',
  filesAttach: 'files:attach',
  chatSend: 'chat:send',
  chatCancel: 'chat:cancel',
  chatChunk: 'chat:chunk',
  chatDone: 'chat:done',
  chatError: 'chat:error',
  runsStart: 'runs:start',
  runsCancel: 'runs:cancel',
  runsListActive: 'runs:listActive',
  runEvent: 'runs:event',
  tracesList: 'traces:list',
  tracesClear: 'traces:clear',
  tracesClearScope: 'traces:clearScope',
  traceUpdate: 'traces:update',
  conversationsList: 'conversations:list',
  conversationsSave: 'conversations:save',
  conversationsDelete: 'conversations:delete',
  conversationsSearch: 'conversations:search',
  conversationsExport: 'conversations:export',
  conversationsSetPreset: 'conversations:setPreset',
  presetsList: 'presets:list',
  presetsSave: 'presets:save',
  presetsDelete: 'presets:delete',
  checkpointsList: 'checkpoints:list',
  checkpointsRefresh: 'checkpoints:refresh',
  durableContextList: 'durableContext:list',
  durableContextSave: 'durableContext:save',
  contextDiagnostics: 'context:diagnostics',
  agentsList: 'agents:list',
  agentsGet: 'agents:get',
  agentsSave: 'agents:save',
  agentsDelete: 'agents:delete',
  skillsList: 'skills:list',
  skillsImport: 'skills:import',
  skillsDelete: 'skills:delete',
  llmWikiStatus: 'llmWiki:status',
  llmWikiReferenceFound: 'llmWiki:referenceFound',
  llmWikiChoose: 'llmWiki:choose',
  llmWikiCreate: 'llmWiki:create',
  llmWikiRemove: 'llmWiki:remove',
  memoryList: 'memory:list',
  memoryWrite: 'memory:write',
  memorySearch: 'memory:search',
  memoryHealth: 'memory:health',
  memoryCompressPropose: 'memory:compressPropose',
  memoryCompressApply: 'memory:compressApply',
  tasksList: 'tasks:list',
  tasksSave: 'tasks:save',
  tasksDelete: 'tasks:delete',
  tasksStart: 'tasks:start',
  tasksMove: 'tasks:move',
  projectsList: 'projects:list',
  projectsSave: 'projects:save',
  projectsDelete: 'projects:delete',
  swimlanesList: 'swimlanes:list',
  swimlanesSave: 'swimlanes:save',
  swimlanesDelete: 'swimlanes:delete',
  schedulesList: 'schedules:list',
  schedulesSave: 'schedules:save',
  schedulesDelete: 'schedules:delete',
  schedulesRunNow: 'schedules:runNow',
  /** Validates a cron expression and returns its next occurrences for the UI (US-1601). */
  schedulesPreview: 'schedules:preview',
  pipelinesList: 'pipelines:list',
  pipelinesSave: 'pipelines:save',
  pipelinesDelete: 'pipelines:delete',
  pipelinesStart: 'pipelines:start',
  pipelineExecutionsList: 'pipelineExecutions:list',
  artifactsList: 'artifacts:list',
  toolActionsList: 'toolActions:list',
  toolActionsAuthorize: 'toolActions:authorize',
  toolEvidenceList: 'toolEvidence:list',
  approvalsList: 'approvals:list',
  approvalsDecide: 'approvals:decide',
  localDataQuery: 'localData:query',
  /** Turns one recorded dictation turn into redacted text (US-1501). */
  voiceTranscribe: 'voice:transcribe',
  /** Turns one passage of a reply into audio on an on-device synthesiser (US-1502). */
  voiceSpeak: 'voice:speak',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  updatesStatus: 'updates:status',
  updatesCheck: 'updates:check',
  updatesRestart: 'updates:restart',
  updateStatusEvent: 'updates:event',
  githubStartDeviceFlow: 'github:startDeviceFlow',
  githubDeviceCode: 'github:deviceCode',
  githubCancelDeviceFlow: 'github:cancelDeviceFlow',
  openExternal: 'shell:openExternal'
} as const;

export interface ChatChunkPayload {
  streamId: string;
  delta: string;
}

export interface ChatDonePayload {
  streamId: string;
}

export interface ChatErrorPayload {
  streamId: string;
  message: string;
}

export interface TraceUpdatePayload {
  trace: ApiTrace;
}

/** Read-only updater lifecycle push (US-1002). Carries no URL and no credential. */
export type UpdateStatusPayload = UpdateStatus;

export type RunEventPayload = RunEvent;

export interface DeviceCodePayload {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
}

export interface DeviceFlowResult {
  ok: boolean;
  message: string;
  /** Whether a token was stored for the given connection. */
  stored: boolean;
}
