import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type {
  AgentConfig,
  ConnectionConfig,
  Conversation,
  ConversationExportResult,
  ConversationSearchHit
} from '@shared/types';
import type { Store } from './store';
import type { Vault } from './vault';
import type { MemoryService } from './memoryService';
import type { LlmWikiService } from './llmWikiService';

/**
 * Backlog coverage: US-403 search IPC and US-404 export IPC.
 *
 * These assert the security boundary rather than the serialisers: the renderer may not
 * choose a destination path, malformed payloads are rejected before reaching the store,
 * and a dismissed dialog writes nothing.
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
    messages: [
      { role: 'user', content: 'How do we ship?' },
      { role: 'assistant', content: 'Carefully.' }
    ],
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  };
}

class FakeStore {
  conversations: Conversation[] = [convo()];
  connections: ConnectionConfig[] = [];
  agents: AgentConfig[] = [];
  searchCalls: Array<[string, number]> = [];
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
  async searchConversations(query: string, limit: number): Promise<ConversationSearchHit[]> {
    this.searchCalls.push([query, limit]);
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
  dir = await fs.mkdtemp(join(tmpdir(), 'acp-export-'));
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

describe('conversations:search IPC (US-403)', () => {
  it('forwards a string query with the default result cap', async () => {
    await invoke(IPC.conversationsSearch, 'plan');
    expect(store.searchCalls).toEqual([['plan', 30]]);
  });

  it('honours an explicit numeric limit', async () => {
    await invoke(IPC.conversationsSearch, 'plan', 5);
    expect(store.searchCalls).toEqual([['plan', 5]]);
  });

  it('rejects a non-string query instead of coercing it', async () => {
    await expect(invoke(IPC.conversationsSearch, { evil: true })).rejects.toThrow(
      /Invalid search query/
    );
    await expect(invoke(IPC.conversationsSearch, 42)).rejects.toThrow(/Invalid search query/);
    expect(store.searchCalls).toEqual([]);
  });

  it('falls back to the default cap when the limit is not a finite number', async () => {
    await invoke(IPC.conversationsSearch, 'plan', Number.NaN);
    await invoke(IPC.conversationsSearch, 'plan', 'all');
    expect(store.searchCalls).toEqual([
      ['plan', 30],
      ['plan', 30]
    ]);
  });
});

describe('conversations:export IPC (US-404)', () => {
  it('writes Markdown to the path returned by the OS save dialog', async () => {
    const target = join(dir, 'chosen.md');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });

    const result = (await invoke(
      IPC.conversationsExport,
      'conv-1',
      'markdown'
    )) as ConversationExportResult;

    expect(result).toMatchObject({ ok: true, cancelled: false, path: target });
    const written = await fs.readFile(target, 'utf8');
    expect(written).toContain('# Rollout plan');
    expect(written).toContain('## Assistant');
  });

  it('writes JSON when that format is requested', async () => {
    const target = join(dir, 'chosen.json');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    await invoke(IPC.conversationsExport, 'conv-1', 'json');
    const parsed = JSON.parse(await fs.readFile(target, 'utf8'));
    expect(parsed.conversation.id).toBe('conv-1');
    expect(parsed.conversation.messages).toHaveLength(2);
  });

  it('suggests a slugified default name and format filter to the dialog', async () => {
    showSaveDialogMock.mockResolvedValue({ canceled: true, filePath: undefined });
    await invoke(IPC.conversationsExport, 'conv-1', 'markdown');
    const options = showSaveDialogMock.mock.calls[0][1];
    expect(options.defaultPath).toBe('Rollout-plan.md');
    expect(options.filters).toEqual([{ name: 'Markdown', extensions: ['md'] }]);
  });

  it('ignores any renderer-supplied path and writes nothing when the dialog is dismissed', async () => {
    showSaveDialogMock.mockResolvedValue({ canceled: true, filePath: undefined });
    const escape = join(dir, 'escape.md');

    const result = (await invoke(
      IPC.conversationsExport,
      'conv-1',
      'markdown',
      escape
    )) as ConversationExportResult;

    expect(result).toEqual({ ok: false, cancelled: true, message: 'Export cancelled.' });
    await expect(fs.readFile(escape, 'utf8')).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('rejects an unsupported format before touching the filesystem', async () => {
    await expect(invoke(IPC.conversationsExport, 'conv-1', 'pdf')).rejects.toThrow(
      /Unsupported export format/
    );
    await expect(invoke(IPC.conversationsExport, 'conv-1', undefined)).rejects.toThrow(
      /Unsupported export format/
    );
    expect(showSaveDialogMock).not.toHaveBeenCalled();
  });

  it('rejects a missing, non-string or oversized conversation id', async () => {
    await expect(invoke(IPC.conversationsExport, '', 'markdown')).rejects.toThrow(
      /Invalid conversation id/
    );
    await expect(invoke(IPC.conversationsExport, { id: 'conv-1' }, 'markdown')).rejects.toThrow(
      /Invalid conversation id/
    );
    await expect(invoke(IPC.conversationsExport, 'x'.repeat(201), 'markdown')).rejects.toThrow(
      /Invalid conversation id/
    );
    expect(showSaveDialogMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown conversation id', async () => {
    await expect(invoke(IPC.conversationsExport, 'missing', 'markdown')).rejects.toThrow(
      /Conversation not found/
    );
    expect(showSaveDialogMock).not.toHaveBeenCalled();
  });

  it('exports an empty conversation as a metadata-only document', async () => {
    store.conversations = [convo({ messages: [] })];
    const target = join(dir, 'empty.md');
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: target });
    await invoke(IPC.conversationsExport, 'conv-1', 'markdown');
    const written = await fs.readFile(target, 'utf8');
    expect(written).toContain('- Messages: 0');
    expect(written).not.toContain('## ');
  });
});
