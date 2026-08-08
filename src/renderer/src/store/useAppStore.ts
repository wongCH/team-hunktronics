import { create } from 'zustand';
import type {
  AppSettings,
  ConnectionConfig,
  McpServer,
  ModelInfo,
  PromptPreset,
  TestResult,
  UpdateStatus,
  VaultStatus
} from '@shared/types';
import { PROVIDER_META } from '@shared/types';
import { api } from '@/lib/api';

/** Longest updater message shown, so a feed or transport error cannot flood the page. */
export const MAX_UPDATE_MESSAGE_CHARS = 300;

/**
 * Bounds an updater message before it is rendered. The main process already redacts the
 * feed URL and server body, so this is the renderer's own belt-and-braces limit.
 */
export function boundedUpdateMessage(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value ?? '');
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'The update check did not report a result.';
  return collapsed.length > MAX_UPDATE_MESSAGE_CHARS
    ? `${collapsed.slice(0, MAX_UPDATE_MESSAGE_CHARS)}…`
    : collapsed;
}

export type Page =
  'dashboard' | 'agents' | 'tasks' | 'chat' | 'memory' | 'operations' | 'data' | 'mcp' | 'settings';

interface AppState {
  ready: boolean;
  vault: VaultStatus | null;
  connections: ConnectionConfig[];
  mcpServers: McpServer[];
  /** Every prompt preset across all connections (US-601); filter by `connectionId` to use. */
  presets: PromptPreset[];
  settings: AppSettings | null;
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsError: string | null;
  /** Read-only updater lifecycle (US-1002); `null` until the first status is read. */
  update: UpdateStatus | null;
  /** True only while a user-initiated check is in flight; the UI is never blocked on it. */
  updateChecking: boolean;
  page: Page;

  loadAll: () => Promise<void>;
  refreshSettings: () => Promise<void>;
  refreshConnections: () => Promise<void>;
  saveConnection: (conn: ConnectionConfig) => Promise<void>;
  deleteConnection: (id: string) => Promise<void>;
  saveMcpServer: (server: McpServer) => Promise<void>;
  deleteMcpServer: (id: string) => Promise<void>;
  refreshPresets: () => Promise<void>;
  savePreset: (preset: PromptPreset) => Promise<void>;
  deletePreset: (id: string) => Promise<void>;
  setSecret: (id: string, secret: string) => Promise<void>;
  clearSecret: (id: string) => Promise<void>;
  testConnection: (id: string) => Promise<TestResult>;
  loadModels: (id: string) => Promise<void>;
  setActiveConnection: (id: string | null) => Promise<void>;
  setActiveModel: (model: string | null) => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  checkForUpdates: () => Promise<void>;
  restartForUpdate: () => Promise<void>;
  setPage: (page: Page) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  ready: false,
  vault: null,
  connections: [],
  mcpServers: [],
  presets: [],
  settings: null,
  models: [],
  modelsLoading: false,
  modelsError: null,
  update: null,
  updateChecking: false,
  page: 'dashboard',

  loadAll: async () => {
    const [vault, connections, mcpServers, settings, presets] = await Promise.all([
      api.vault.status(),
      api.connections.list(),
      api.mcpServers.list(),
      api.settings.get(),
      api.presets.list()
    ]);
    set({ vault, connections, mcpServers, settings, presets, ready: true });
    api.updates.onStatus((status) =>
      set({ update: { ...status, message: boundedUpdateMessage(status.message) } })
    );
    // Reading the status is local bookkeeping, never a network call, and startup never
    // waits on it: the updater stays inert until the user opts in (US-1002).
    void api.updates
      .status()
      .then((status) =>
        set({ update: { ...status, message: boundedUpdateMessage(status.message) } })
      )
      .catch(() => undefined);
    if (settings.activeConnectionId) {
      await get().loadModels(settings.activeConnectionId);
    }
  },

  /**
   * Re-reads settings the main process owns and the renderer cannot patch — `llmWikiPath` is
   * set by the llm-wiki handlers, so without this the referenced vault stays invisible here
   * until the next launch.
   */
  refreshSettings: async () => {
    set({ settings: await api.settings.get() });
  },

  refreshConnections: async () => {
    set({ connections: await api.connections.list() });
  },

  saveConnection: async (conn) => {
    const connections = await api.connections.upsert(conn);
    set({ connections });
  },

  deleteConnection: async (id) => {
    const connections = await api.connections.remove(id);
    const { settings } = get();
    const patch: Partial<AppSettings> = {};
    if (settings?.activeConnectionId === id) {
      patch.activeConnectionId = null;
      patch.activeModel = null;
    }
    // Presets are deleted with their connection main-side, so re-read rather than filter.
    set({ connections, models: [], presets: await api.presets.list() });
    if (Object.keys(patch).length) await get().updateSettings(patch);
  },

  refreshPresets: async () => {
    set({ presets: await api.presets.list() });
  },

  savePreset: async (preset) => {
    await api.presets.save(preset);
    await get().refreshPresets();
  },

  deletePreset: async (id) => {
    await api.presets.delete(id);
    await get().refreshPresets();
  },

  saveMcpServer: async (server) => {
    const mcpServers = await api.mcpServers.save(server);
    set({ mcpServers });
  },

  deleteMcpServer: async (id) => {
    const mcpServers = await api.mcpServers.delete(id);
    set({ mcpServers });
  },

  setSecret: async (id, secret) => {
    await api.secrets.set(id, secret);
    await get().refreshConnections();
  },

  clearSecret: async (id) => {
    await api.secrets.clear(id);
    await get().refreshConnections();
  },

  testConnection: (id) => api.connections.test(id),

  loadModels: async (id) => {
    set({ modelsLoading: true, modelsError: null, models: [] });
    try {
      const models = await api.models.list(id);
      set({ models, modelsLoading: false });
    } catch (err) {
      const conn = get().connections.find((c) => c.id === id);
      const suggested = conn ? (PROVIDER_META[conn.providerType].suggestedModels ?? []) : [];
      set({
        models: suggested.map((m) => ({ id: m })),
        modelsLoading: false,
        modelsError: (err as Error).message
      });
    }
  },

  setActiveConnection: async (id) => {
    await get().updateSettings({ activeConnectionId: id, activeModel: null });
    if (id) {
      await get().loadModels(id);
      const conn = get().connections.find((c) => c.id === id);
      const models = get().models;
      const next = conn?.defaultModel ?? models[0]?.id ?? null;
      if (next) await get().setActiveModel(next);
    } else {
      set({ models: [] });
    }
  },

  setActiveModel: async (model) => {
    await get().updateSettings({ activeModel: model });
  },

  updateSettings: async (patch) => {
    const settings = await api.settings.set(patch);
    set({ settings });
  },

  checkForUpdates: async () => {
    if (get().updateChecking) return;
    set({ updateChecking: true });
    try {
      const status = await api.updates.check();
      set({ update: { ...status, message: boundedUpdateMessage(status.message) } });
    } catch (reason) {
      // A failed check is reported in place; it never throws into the page and never
      // leaves the app in a blocked state.
      set((state) => ({
        update: {
          state: 'error',
          enabled: state.update?.enabled ?? false,
          message: boundedUpdateMessage(reason)
        }
      }));
    } finally {
      set({ updateChecking: false });
    }
  },

  restartForUpdate: async () => {
    try {
      const status = await api.updates.restart();
      set({ update: { ...status, message: boundedUpdateMessage(status.message) } });
    } catch (reason) {
      set((state) => ({
        update: {
          state: 'error',
          enabled: state.update?.enabled ?? false,
          message: boundedUpdateMessage(reason)
        }
      }));
    }
  },

  setPage: (page) => set({ page })
}));
