import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type {
  AgentConfig,
  ConnectionConfig,
  Conversation,
  ConversationExportResult
} from '@shared/types';
import type { Store } from './store';
import type { Vault } from './vault';
import type { MemoryService } from './memoryService';
import type { LlmWikiService } from './llmWikiService';

/**
 * QA coverage for the US-404 export IPC beyond the happy path: overwrite semantics, an
 * extension-less user choice, dialog failures, and the guarantee that the renderer cannot
 * influence the destination directory.
 */
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>()
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn) },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  BrowserWindow: class {}
}));
vi.mock('./providers', () => ({ getProvider: vi.fn() }));
vi.mock('./github/deviceFlow', () => ({ startDeviceFlow: vi.fn() }));

import { dialog } from 'electron';
import { registerIpc } from './ipc';
import { IPC } from '@shared/ipc';

const showSaveDialogMock = dialog.showSaveDialog as unknown as ReturnType<typeof vi.fn>;

function convo(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-1',
    title: 'Rollout plan',
    connectionId: 'conn-1',
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'How do we ship?' }],
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  };
}

class FakeStore {
  conversations: Conversation[] = [convo()];
  connections: ConnectionConfig[] = [];
  agents: AgentConfig[] = [];
  async listConversations() {
    return this.conversations;
  }
  async getConversation(id: string) {
    return this.conversations.find((c) => c.id === id);
  }
  async listConnections() {
    return this.connections;
  }
  async listAgents() {
    return this.agents;
  }
  async searchConversations() {
    return [];
  }
  async listMcpServers() {
    return [];
  }
}

class FakeVault {
  isAvailable() {
    return true;
  }
  backendName() {
    return 'test';
  }
  async getSecret() {
    return null;
  }
  async hasSecret() {
    return false;
  }
  async setSecret() {}
  async clearSecret() {}
}

let store: FakeStore;
let dir: string;

const invoke = (channel: string, ...args: unknown[]): unknown =>
  handlers.get(channel)!(null, ...args);

beforeEach(async () => {
  handlers.clear();
  showSaveDialogMock.mockReset();
  store = new FakeStore();
  dir = await fs.mkdtemp(join(tmpdir(), 'acp-export-qa-'));
  registerIpc({
    getWindow: () => ({ webContents: { send: vi.fn() } }) as never,
    store: store as unknown as Store,
    vault: new FakeVault() as unknown as Vault,
    memory: {} as unknown as MemoryService,
    llmWiki: {} as unknown as LlmWikiService
  });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('conversations:export — write semantics (US-404)', () => {
  it('replaces an existing file rather than appending to it', async () => {
    const target = join(dir, 'existing.md');
    await fs.writeFile(target, 'STALE CONTENT THAT MUST NOT SURVIVE\n'.repeat(50), 'utf8');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });

    const result = (await invoke(
      IPC.conversationsExport,
      'conv-1',
      'markdown'
    )) as ConversationExportResult;

    expect(result.ok).toBe(true);
    const written = await fs.readFile(target, 'utf8');
    expect(written).not.toContain('STALE CONTENT');
    expect(written.startsWith('# Rollout plan')).toBe(true);
  });

  it('writes exactly one file and leaves the rest of the directory untouched', async () => {
    const target = join(dir, 'only.json');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    await invoke(IPC.conversationsExport, 'conv-1', 'json');
    expect(await fs.readdir(dir)).toEqual(['only.json']);
  });

  it('honours a user-chosen name with no extension without inventing a path', async () => {
    const target = join(dir, 'no-extension');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    const result = (await invoke(
      IPC.conversationsExport,
      'conv-1',
      'json'
    )) as ConversationExportResult;
    expect(result.path).toBe(target);
    // Documented behaviour: the handler does not append `.json` for the user.
    expect(await fs.readdir(dir)).toEqual(['no-extension']);
    expect(JSON.parse(await fs.readFile(target, 'utf8')).exportVersion).toBe(1);
  });

  it('reports the chosen basename back to the renderer without the full path', async () => {
    const target = join(dir, 'named.md');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    const result = (await invoke(
      IPC.conversationsExport,
      'conv-1',
      'markdown'
    )) as ConversationExportResult;
    expect(result.message).toBe('Exported to named.md.');
  });

  it('surfaces a filesystem failure as a rejection instead of a false success', async () => {
    showSaveDialogMock.mockResolvedValue({
      canceled: false,
      filePath: join(dir, 'missing', 'x.md')
    });
    await expect(invoke(IPC.conversationsExport, 'conv-1', 'markdown')).rejects.toThrow();
  });

  it('propagates a dialog failure without writing anything', async () => {
    showSaveDialogMock.mockRejectedValue(new Error('dialog exploded'));
    await expect(invoke(IPC.conversationsExport, 'conv-1', 'markdown')).rejects.toThrow(
      /dialog exploded/
    );
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('ignores extra renderer-supplied arguments entirely', async () => {
    const target = join(dir, 'chosen.md');
    const decoy = join(dir, 'decoy.md');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    await invoke(IPC.conversationsExport, 'conv-1', 'markdown', decoy, { filePath: decoy });
    expect(await fs.readdir(dir)).toEqual(['chosen.md']);
  });

  it('never passes a renderer value into the dialog options beyond the derived name', async () => {
    showSaveDialogMock.mockResolvedValue({ canceled: true, filePath: undefined });
    store.conversations = [convo({ title: '../../escape' })];
    await invoke(IPC.conversationsExport, 'conv-1', 'json');
    const options = showSaveDialogMock.mock.calls[0][1] as { defaultPath: string };
    expect(options.defaultPath).toBe('escape.json');
    expect(options.defaultPath).not.toContain('/');
  });

  it('redacts token-shaped strings in the file that lands on disk', async () => {
    store.conversations = [
      convo({ messages: [{ role: 'user', content: 'api_key: sk-live-9f8e7d6c5b4a3210' }] })
    ];
    const target = join(dir, 'redacted.json');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    await invoke(IPC.conversationsExport, 'conv-1', 'json');
    expect(await fs.readFile(target, 'utf8')).not.toContain('sk-live-9f8e7d6c5b4a3210');
  });
});

describe('conversations:search — boundary validation (US-403)', () => {
  it('rejects an array or boolean query rather than stringifying it', async () => {
    await expect(invoke(IPC.conversationsSearch, ['plan'])).rejects.toThrow(/Invalid search query/);
    await expect(invoke(IPC.conversationsSearch, true)).rejects.toThrow(/Invalid search query/);
  });

  it('accepts an omitted query and returns without touching the database', async () => {
    await expect(invoke(IPC.conversationsSearch)).resolves.toEqual([]);
  });
});
