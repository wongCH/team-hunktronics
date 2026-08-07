import { app, BrowserWindow, shell } from 'electron';
import { join } from 'path';
import { Store } from './store';
import { Vault } from './vault';
import { registerIpc, registerPipelineIpc, registerScheduleIpc } from './ipc';
import { MemoryService } from './memoryService';
import { ScheduleService } from './scheduleService';
import { sweepTeam } from './teamHeartbeat';
import { PipelineService } from './pipelineService';
import { LlmWikiService } from './llmWikiService';
import { allowMediaPermission } from './transcription';
import type { McpHub } from './mcpService';

app.setName('Agent Control Panel');

let mainWindow: BrowserWindow | null = null;
let scheduleService: ScheduleService | null = null;
let activeMcpHub: McpHub | null = null;
let activeStore: Store | null = null;
let memoryMaintenanceTimer: ReturnType<typeof setInterval> | null = null;
/** Last read of the dictation opt-in, for the synchronous permission check handler. */
let voiceConsent = false;

async function refreshVoiceConsent(): Promise<boolean> {
  try {
    const settings = await activeStore?.getSettings();
    voiceConsent = settings?.voiceInputEnabled === true;
  } catch {
    // Unreadable settings are not consent.
    voiceConsent = false;
  }
  return voiceConsent;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#ffffff',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  mainWindow.on('ready-to-show', () => mainWindow?.show());

  // Security: nothing the renderer asks Chromium for is granted by default. Only audio
  // capture is reachable, and only while the user's dictation opt-in is on (US-1501) —
  // otherwise the microphone cannot be opened even by a page that asks for it.
  const permissions = mainWindow.webContents.session;
  permissions.setPermissionRequestHandler((_contents, permission, callback, details) => {
    void refreshVoiceConsent().then((voiceInputEnabled) =>
      callback(
        allowMediaPermission({
          permission,
          voiceInputEnabled,
          mediaTypes: (details as { mediaTypes?: string[] }).mediaTypes
        })
      )
    );
  });
  permissions.setPermissionCheckHandler((_contents, permission, _origin, details) => {
    // This one must answer synchronously, so it uses the value the request handler last
    // read. Chromium always runs the request handler first for a capture prompt, so the
    // cached answer is the one the user just consented (or refused) to.
    const mediaType = (details as { mediaType?: string }).mediaType;
    return allowMediaPermission({
      permission,
      voiceInputEnabled: voiceConsent,
      mediaTypes: mediaType ? [mediaType] : []
    });
  });
  void refreshVoiceConsent();

  // Security: block in-app navigation and route external links to the OS browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL'];
    if (devUrl && url.startsWith(devUrl)) return;
    event.preventDefault();
  });

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl) {
    mainWindow.loadURL(devUrl);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  const userDataDir = app.getPath('userData');
  const store = new Store(userDataDir);
  activeStore = store;
  const vault = new Vault(userDataDir);
  const memory = new MemoryService(userDataDir);
  const llmWiki = new LlmWikiService();
  const { runService, mcpHub, updateService } = registerIpc({
    getWindow: () => mainWindow,
    store,
    vault,
    memory,
    llmWiki,
    isPackaged: app.isPackaged
  });
  activeMcpHub = mcpHub;
  scheduleService = new ScheduleService({
    listSchedules: () => store.listSchedules(),
    saveSchedule: (schedule) => store.saveSchedule(schedule),
    getAgent: (id) => store.getAgent(id),
    getConversation: (id) => store.getConversation(id),
    saveConversation: (conversation) => store.saveConversation(conversation),
    startRun: (command) => runService.start(command),
    // Reads durable state only. No provider or model dependency is reachable from here,
    // which is what keeps a heartbeat sweep free of per-agent model calls (US-1602).
    sweepTeam: async () =>
      sweepTeam({
        agents: await store.listAgents(),
        tasks: await store.listTasks(),
        runs: store.listRuns(200),
        now: Date.now()
      })
  });
  const pipelineService = new PipelineService({
    getPipeline: (id) => store.getPipeline(id),
    listExecutions: () => store.listPipelineExecutions(),
    getExecution: (id) => store.getPipelineExecution(id),
    saveExecution: (execution) => store.savePipelineExecution(execution),
    listArtifacts: () => store.listArtifacts(),
    saveArtifact: (artifact) => store.saveArtifact(artifact),
    listAgents: () => store.listAgents(),
    saveConversation: (conversation) => store.saveConversation(conversation),
    getConversation: (id) => store.getConversation(id),
    startRun: (command) => runService.start(command)
  });
  runService.subscribe((event) => {
    void scheduleService
      ?.handleRunEvent(event)
      .catch((error) => console.error('Schedule event handling failed.', error));
    void pipelineService
      .handleRunEvent(event)
      .catch((error) => console.error('Pipeline event handling failed.', error));
    if (
      event.type === 'state' &&
      event.run.agentId &&
      ['completed', 'failed', 'cancelled'].includes(event.run.status)
    ) {
      void memory
        .appendDailyLog(
          event.run.agentId,
          `## ${new Date(event.run.updatedAt).toISOString()} · Agent run\n- Run: ${event.run.id}\n- Conversation: ${event.run.conversationId}\n- Status: ${event.run.status}\n- Outcome: ${event.run.outputSummary || 'No output was produced.'}\n- Artifacts: ${event.run.artifactRefs?.join(', ') || 'None'}\n- Error: ${event.run.error ?? 'None'}`,
          event.run.updatedAt
        )
        .catch((error) => console.error('Could not append agent memory log.', error));
    }
  });
  registerScheduleIpc(store, scheduleService);
  registerPipelineIpc(store, pipelineService);
  scheduleService.start();
  void memory.maintain().catch((error) => console.error('Memory maintenance failed.', error));
  memoryMaintenanceTimer = setInterval(
    () =>
      void memory.maintain().catch((error) => console.error('Memory maintenance failed.', error)),
    86_400_000
  );

  createWindow();

  // Opt-in only, and non-fatal by construction: a disabled or failing updater resolves to
  // a status message rather than throwing into startup (US-1002).
  void updateService.check();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  scheduleService?.stop();
  activeMcpHub?.disposeAll();
  activeMcpHub = null;
  if (memoryMaintenanceTimer) clearInterval(memoryMaintenanceTimer);
  memoryMaintenanceTimer = null;
  // Checkpoints the SQLite write-ahead log so the next start opens a clean database.
  activeStore?.close();
  activeStore = null;
});
