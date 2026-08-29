import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, ConnectionConfig } from '@shared/types';
import { PROVIDER_META } from '@shared/types';

const mocks = vi.hoisted(() => ({
  connectionsList: vi.fn(),
  connectionsRemove: vi.fn(),
  modelsList: vi.fn(),
  presetsList: vi.fn(),
  settingsGet: vi.fn(),
  settingsSet: vi.fn()
}));

vi.mock('@/lib/api', () => ({
  api: {
    vault: { status: vi.fn() },
    connections: {
      list: mocks.connectionsList,
      upsert: vi.fn(),
      remove: mocks.connectionsRemove,
      test: vi.fn()
    },
    mcpServers: { list: vi.fn(), save: vi.fn(), delete: vi.fn() },
    secrets: { set: vi.fn(), clear: vi.fn(), has: vi.fn() },
    models: { list: mocks.modelsList },
    presets: { list: mocks.presetsList, save: vi.fn(), remove: vi.fn() },
    settings: { get: mocks.settingsGet, set: mocks.settingsSet }
  }
}));

import { useAppStore } from './useAppStore';

const settings: AppSettings = {
  theme: 'indigo-nebula',
  experimentalCopilot: false,
  activeConnectionId: 'connection-1',
  activeModel: 'gpt-4o',
  llmWikiPath: null,
  githubClientId: 'client-id',
  autoUpdateEnabled: false,
  speakRepliesEnabled: false,
  speechVoiceUri: null,
  speechRate: 1,
  speechLang: null,
  speechEngine: 'system',
  speechConnectionId: null,
  speechModel: null,
  voiceInputEnabled: false,
  voiceConnectionId: null,
  voiceModel: null,
  voiceRemoteAudioAllowed: false,
  backgroundSchedulesEnabled: false,
  onboardingCompletedAt: null
};

function connection(id: string, overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id,
    providerType: 'openai',
    label: id,
    hasKey: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  };
}

const initialState = useAppStore.getState();

beforeEach(() => {
  useAppStore.setState(initialState, true);
  mocks.connectionsList.mockReset().mockResolvedValue([]);
  mocks.connectionsRemove.mockReset().mockResolvedValue([]);
  mocks.modelsList.mockReset().mockResolvedValue([]);
  mocks.presetsList.mockReset().mockResolvedValue([]);
  mocks.settingsGet.mockReset().mockResolvedValue(settings);
  // `updateSettings` stores whatever the main process echoes back.
  mocks.settingsSet.mockReset().mockImplementation(async (patch: Partial<AppSettings>) => ({
    ...settings,
    ...patch
  }));
});

describe('loadModels', () => {
  it('stores the models the provider reports', async () => {
    mocks.modelsList.mockResolvedValue([{ id: 'gpt-4o' }, { id: 'o3-mini' }]);
    await useAppStore.getState().loadModels('connection-1');
    const state = useAppStore.getState();
    expect(state.models).toEqual([{ id: 'gpt-4o' }, { id: 'o3-mini' }]);
    expect(state.modelsLoading).toBe(false);
    expect(state.modelsError).toBeNull();
  });

  it('falls back to the provider suggestions when the list endpoint fails', async () => {
    useAppStore.setState({ connections: [connection('connection-1', { providerType: 'ollama' })] });
    mocks.modelsList.mockRejectedValue(new Error('connection refused'));

    await useAppStore.getState().loadModels('connection-1');

    const state = useAppStore.getState();
    expect(state.models).toEqual(PROVIDER_META.ollama.suggestedModels?.map((id) => ({ id })));
    expect(state.modelsError).toBe('connection refused');
    expect(state.modelsLoading).toBe(false);
  });

  it('reports the error without suggestions when the connection is unknown', async () => {
    mocks.modelsList.mockRejectedValue(new Error('no such connection'));
    await useAppStore.getState().loadModels('missing');
    const state = useAppStore.getState();
    expect(state.models).toEqual([]);
    expect(state.modelsError).toBe('no such connection');
    expect(state.modelsLoading).toBe(false);
  });
});

/**
 * `llmWikiPath` is set by the main process when a vault is referenced, and the renderer is
 * forbidden from patching it — so it can only become visible here by re-reading settings.
 * Onboarding depends on that: without it the vault step would look undone forever.
 */
describe('refreshSettings', () => {
  it('re-reads settings the renderer cannot patch', async () => {
    mocks.settingsGet.mockResolvedValue({ ...settings, llmWikiPath: '/wiki' });

    await useAppStore.getState().refreshSettings();

    expect(useAppStore.getState().settings?.llmWikiPath).toBe('/wiki');
    expect(mocks.settingsSet).not.toHaveBeenCalled();
  });
});

describe('deleteConnection', () => {
  it('clears the active connection and model when the active one is removed', async () => {
    useAppStore.setState({ settings, connections: [connection('connection-1')] });

    await useAppStore.getState().deleteConnection('connection-1');

    expect(mocks.settingsSet).toHaveBeenCalledWith({
      activeConnectionId: null,
      activeModel: null
    });
    expect(useAppStore.getState().models).toEqual([]);
  });

  it('leaves the active selection alone when a different connection is removed', async () => {
    useAppStore.setState({ settings, connections: [connection('connection-1')] });

    await useAppStore.getState().deleteConnection('connection-2');

    expect(mocks.settingsSet).not.toHaveBeenCalled();
    expect(useAppStore.getState().settings?.activeConnectionId).toBe('connection-1');
  });
});

describe('setActiveConnection', () => {
  it("prefers the connection's default model over the first listed model", async () => {
    useAppStore.setState({
      settings,
      connections: [connection('connection-2', { defaultModel: 'o3-mini' })]
    });
    mocks.modelsList.mockResolvedValue([{ id: 'gpt-4o' }, { id: 'o3-mini' }]);

    await useAppStore.getState().setActiveConnection('connection-2');

    expect(mocks.settingsSet).toHaveBeenLastCalledWith({ activeModel: 'o3-mini' });
  });

  it('falls back to the first listed model when there is no default', async () => {
    useAppStore.setState({ settings, connections: [connection('connection-2')] });
    mocks.modelsList.mockResolvedValue([{ id: 'gpt-4o' }, { id: 'o3-mini' }]);

    await useAppStore.getState().setActiveConnection('connection-2');

    expect(mocks.settingsSet).toHaveBeenLastCalledWith({ activeModel: 'gpt-4o' });
  });

  it('clears models and does not pick a model when deselecting', async () => {
    useAppStore.setState({ settings, models: [{ id: 'gpt-4o' }] });

    await useAppStore.getState().setActiveConnection(null);

    expect(mocks.settingsSet).toHaveBeenCalledTimes(1);
    expect(mocks.settingsSet).toHaveBeenCalledWith({
      activeConnectionId: null,
      activeModel: null
    });
    expect(useAppStore.getState().models).toEqual([]);
  });
});

describe('setPage', () => {
  it('switches the visible page', () => {
    useAppStore.getState().setPage('operations');
    expect(useAppStore.getState().page).toBe('operations');
  });
});
