import { describe, it, expect } from 'vitest';
import type { AgentConfig, ConnectionConfig, Conversation } from '@shared/types';
import {
  EXPORT_FORMAT_EXTENSION,
  exportContext,
  exportFileName,
  isExportFormat,
  renderExport,
  toJson,
  toMarkdown
} from './conversationExport';

/**
 * Backlog coverage: US-404 (export a conversation as Markdown / JSON), including the
 * model + timestamp metadata the story requires and the redaction guarantee that keeps
 * credentials out of files leaving the app.
 */

const EXPORTED_AT = Date.UTC(2026, 0, 2, 3, 4, 5);

function convo(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-1',
    title: 'Rollout plan',
    connectionId: 'conn-1',
    model: 'gpt-4o',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second question' }
    ],
    createdAt: Date.UTC(2026, 0, 1),
    updatedAt: Date.UTC(2026, 0, 1, 12),
    ...overrides
  };
}

describe('isExportFormat — IPC payload validation (US-404)', () => {
  it('accepts only the two supported formats', () => {
    expect(isExportFormat('markdown')).toBe(true);
    expect(isExportFormat('json')).toBe(true);
  });

  it('rejects anything else crossing the preload boundary', () => {
    for (const value of ['md', 'MARKDOWN', '', null, undefined, 0, {}, ['json']]) {
      expect(isExportFormat(value)).toBe(false);
    }
  });
});

describe('exportFileName — safe default path (US-404)', () => {
  it('slugifies the title and appends the format extension', () => {
    expect(exportFileName({ id: 'conv-1', title: 'Rollout plan!' }, 'markdown')).toBe(
      'Rollout-plan.md'
    );
    expect(exportFileName({ id: 'conv-1', title: 'Rollout plan!' }, 'json')).toBe(
      'Rollout-plan.json'
    );
  });

  it('strips separators so a crafted title cannot traverse directories', () => {
    const name = exportFileName({ id: 'conv-1', title: '../../etc/passwd' }, 'markdown');
    expect(name).toBe('etc-passwd.md');
    expect(name).not.toContain('/');
    expect(name).not.toContain('..');
  });

  it('strips shell and NUL-adjacent metacharacters from the suggestion', () => {
    const name = exportFileName({ id: 'conv-1', title: 'a; rm -rf ~ && $(whoami)' }, 'json');
    expect(name).toMatch(/^[A-Za-z0-9-]+\.json$/);
  });

  it('falls back to the conversation id when the title has no usable characters', () => {
    expect(exportFileName({ id: 'abcdef123456', title: '???' }, 'markdown')).toBe(
      'conversation-abcdef12.md'
    );
    expect(exportFileName({ id: 'abcdef123456', title: '' }, 'json')).toBe(
      'conversation-abcdef12.json'
    );
  });

  it('bounds the stem length well below any filesystem limit', () => {
    const name = exportFileName({ id: 'conv-1', title: 'x'.repeat(400) }, 'markdown');
    expect(name.length).toBeLessThanOrEqual(64);
  });

  it('exposes the extension map used by the save dialog filters', () => {
    expect(EXPORT_FORMAT_EXTENSION).toEqual({ markdown: 'md', json: 'json' });
  });
});

/**
 * Backlog coverage: US-408 — an exported transcript must open on another machine, so a
 * Windows device name can never be the stem and a non-Latin title must stay readable.
 */
describe('exportFileName — portable names (US-408)', () => {
  const RESERVED = [
    'CON',
    'PRN',
    'AUX',
    'NUL',
    ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
    ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`)
  ];

  it.each(RESERVED)('never suggests the Windows device name %s as a stem', (device) => {
    for (const format of ['markdown', 'json'] as const) {
      const extension = EXPORT_FORMAT_EXTENSION[format];
      const name = exportFileName({ id: 'abcdefgh', title: device }, format);
      expect(name).toBe(`${device}-export.${extension}`);
      expect(name.slice(0, -(extension.length + 1))).not.toMatch(
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
      );
    }
  });

  it('guards the reserved stem however the title is cased or padded', () => {
    expect(exportFileName({ id: 'abcdefgh', title: 'nul' }, 'json')).toBe('nul-export.json');
    expect(exportFileName({ id: 'abcdefgh', title: ' Com9 ' }, 'markdown')).toBe('Com9-export.md');
    expect(exportFileName({ id: 'abcdefgh', title: 'CON.md' }, 'markdown')).toBe('CON-md.md');
  });

  it('leaves a name that merely starts with a device name alone', () => {
    expect(exportFileName({ id: 'abcdefgh', title: 'console' }, 'markdown')).toBe('console.md');
    // COM0 and LPT0 are not devices, so they need no suffix.
    expect(exportFileName({ id: 'abcdefgh', title: 'COM0' }, 'markdown')).toBe('COM0.md');
  });

  it('keeps a non-Latin title readable instead of falling back to the id', () => {
    expect(exportFileName({ id: 'abcdefgh1234', title: '日本語のタイトル' }, 'markdown')).toBe(
      '日本語のタイトル.md'
    );
    expect(exportFileName({ id: 'abcdefgh1234', title: 'Отчёт о выпуске' }, 'json')).toBe(
      'Отчёт-о-выпуске.json'
    );
    expect(exportFileName({ id: 'abcdefgh1234', title: '发布计划 v2' }, 'markdown')).toBe(
      '发布计划-v2.md'
    );
  });

  it('keeps accents instead of stripping them down to a bare letter', () => {
    expect(exportFileName({ id: 'abcdefgh', title: 'Réunion café' }, 'markdown')).toBe(
      'Réunion-café.md'
    );
  });

  it('still refuses every separator and control character in a non-Latin title', () => {
    const name = exportFileName(
      { id: 'abcdefgh', title: '../日本\\語:のタイトル\u0000\u202e' },
      'markdown'
    );
    expect(name).toBe('日本-語-のタイトル.md');
    expect(name).not.toMatch(/[<>:"/\\|?*\u0000-\u001f\u202a-\u202e]/);
    expect(name).not.toContain('..');
  });

  it('bounds a non-Latin stem by code point without splitting a surrogate pair', () => {
    const name = exportFileName({ id: 'abcdefgh', title: '🚀'.repeat(200) }, 'json');
    // Astral emoji are neither letters nor digits, so they slug away entirely.
    expect(name).toBe('conversation-abcdefgh.json');
    const mixed = exportFileName({ id: 'abcdefgh', title: '漢'.repeat(400) }, 'markdown');
    expect([...mixed.slice(0, -3)]).toHaveLength(60);
    expect(mixed.endsWith('.md')).toBe(true);
  });

  it('still carries the requested extension for every hostile title', () => {
    for (const title of ['', 'CON', 'nul', '日本語のタイトル', '???', '../x', '.'.repeat(10)]) {
      expect(exportFileName({ id: 'abcdefgh', title }, 'markdown').endsWith('.md')).toBe(true);
      expect(exportFileName({ id: 'abcdefgh', title }, 'json').endsWith('.json')).toBe(true);
    }
  });
});

describe('toMarkdown (US-404)', () => {
  it('emits a title, metadata block and one heading per message in order', () => {
    const markdown = toMarkdown(convo(), {
      connectionLabel: 'Work OpenAI',
      agentName: 'Scout',
      exportedAt: EXPORTED_AT
    });
    expect(markdown.startsWith('# Rollout plan\n')).toBe(true);
    expect(markdown).toContain('- Conversation ID: `conv-1`');
    expect(markdown).toContain('- Model: gpt-4o');
    expect(markdown).toContain('- Connection: Work OpenAI');
    expect(markdown).toContain('- Agent: Scout');
    expect(markdown).toContain('- Created: 2026-01-01T00:00:00.000Z');
    expect(markdown).toContain('- Last updated: 2026-01-01T12:00:00.000Z');
    expect(markdown).toContain('- Exported: 2026-01-02T03:04:05.000Z');
    expect(markdown).toContain('- Messages: 4');

    const headings = markdown.match(/^## .+$/gm);
    expect(headings).toEqual(['## System', '## You', '## Assistant', '## You']);
    expect(markdown.indexOf('First question')).toBeLessThan(markdown.indexOf('First answer'));
    expect(markdown.indexOf('First answer')).toBeLessThan(markdown.indexOf('Second question'));
    expect(markdown.endsWith('\n')).toBe(true);
  });

  it('falls back to recorded ids when the connection or agent was deleted', () => {
    const markdown = toMarkdown(convo({ agentId: 'agent-9' }), { exportedAt: EXPORTED_AT });
    expect(markdown).toContain('- Connection: conn-1');
    expect(markdown).toContain('- Agent: agent-9');
  });

  it('records missing model and connection explicitly instead of leaving them blank', () => {
    const markdown = toMarkdown(convo({ model: null, connectionId: null }), {
      exportedAt: EXPORTED_AT
    });
    expect(markdown).toContain('- Model: not recorded');
    expect(markdown).toContain('- Connection: not recorded');
  });

  it('handles an empty conversation without emitting message headings', () => {
    const markdown = toMarkdown(convo({ messages: [], title: '' }), { exportedAt: EXPORTED_AT });
    expect(markdown.startsWith('# Untitled conversation\n')).toBe(true);
    expect(markdown).toContain('- Messages: 0');
    expect(markdown.match(/^## /gm)).toBeNull();
    expect(markdown.endsWith('\n')).toBe(true);
  });

  it('redacts token-shaped strings so exports never carry credentials', () => {
    const markdown = toMarkdown(
      convo({
        messages: [
          { role: 'user', content: 'call it with Authorization: Bearer sk-live-9f8e7d6c5b4a3210' },
          { role: 'assistant', content: 'token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abcdefgh' }
        ]
      }),
      { exportedAt: EXPORTED_AT }
    );
    expect(markdown).not.toContain('sk-live-9f8e7d6c5b4a3210');
    expect(markdown).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abcdefgh');
    expect(markdown).toContain('[redacted]');
  });
});

describe('toJson (US-404)', () => {
  it('emits a versioned envelope with ISO timestamps and ordered messages', () => {
    const parsed = JSON.parse(
      toJson(convo({ agentId: 'agent-9', threadType: 'direct' }), {
        connectionLabel: 'Work OpenAI',
        agentName: 'Scout',
        exportedAt: EXPORTED_AT
      })
    );
    expect(parsed.exportVersion).toBe(1);
    expect(parsed.exportedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(parsed.conversation).toMatchObject({
      id: 'conv-1',
      title: 'Rollout plan',
      threadType: 'direct',
      agentId: 'agent-9',
      agentName: 'Scout',
      connectionId: 'conn-1',
      connectionLabel: 'Work OpenAI',
      model: 'gpt-4o',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T12:00:00.000Z'
    });
    expect(parsed.conversation.messages).toEqual([
      { seq: 0, role: 'system', content: 'You are helpful.' },
      { seq: 1, role: 'user', content: 'First question' },
      { seq: 2, role: 'assistant', content: 'First answer' },
      { seq: 3, role: 'user', content: 'Second question' }
    ]);
  });

  it('nulls missing agent and connection labels rather than omitting the keys', () => {
    const parsed = JSON.parse(toJson(convo(), { exportedAt: EXPORTED_AT }));
    expect(parsed.conversation.agentId).toBeNull();
    expect(parsed.conversation.agentName).toBeNull();
    expect(parsed.conversation.connectionLabel).toBeNull();
    expect(parsed.conversation.threadType).toBeNull();
  });

  it('produces valid JSON with an empty message array for an empty conversation', () => {
    const parsed = JSON.parse(toJson(convo({ messages: [] }), { exportedAt: EXPORTED_AT }));
    expect(parsed.conversation.messages).toEqual([]);
  });

  it('redacts token-shaped strings in the machine-readable output too', () => {
    const text = toJson(
      convo({ messages: [{ role: 'user', content: 'api_key: sk-live-9f8e7d6c5b4a3210' }] }),
      { exportedAt: EXPORTED_AT }
    );
    expect(text).not.toContain('sk-live-9f8e7d6c5b4a3210');
    expect(JSON.parse(text).conversation.messages[0].content).toContain('[redacted]');
  });
});

describe('renderExport / exportContext (US-404)', () => {
  it('routes each format to the matching serialiser', () => {
    expect(renderExport(convo(), 'markdown', { exportedAt: EXPORTED_AT }).startsWith('#')).toBe(
      true
    );
    expect(renderExport(convo(), 'json', { exportedAt: EXPORTED_AT }).startsWith('{')).toBe(true);
  });

  it('resolves display labels and tolerates deleted agents and connections', () => {
    const connections = [{ id: 'conn-1', label: 'Work OpenAI' } as ConnectionConfig];
    const agents = [{ id: 'agent-9', name: 'Scout' } as AgentConfig];
    expect(exportContext(convo({ agentId: 'agent-9' }), connections, agents, EXPORTED_AT)).toEqual({
      connectionLabel: 'Work OpenAI',
      agentName: 'Scout',
      exportedAt: EXPORTED_AT
    });
    expect(exportContext(convo({ agentId: 'gone' }), [], [], EXPORTED_AT)).toEqual({
      connectionLabel: null,
      agentName: null,
      exportedAt: EXPORTED_AT
    });
  });
});
