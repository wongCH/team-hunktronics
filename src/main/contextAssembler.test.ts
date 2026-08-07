import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@shared/types';
import { assembleContext } from './contextAssembler';

describe('assembleContext', () => {
  it('always includes identity, curated memory, and the current user input', () => {
    const result = assembleContext({
      identity: 'You are a research specialist.',
      llmWikiContext: '## Identity\nName: Ada\nRole: Engineering lead',
      teamMemory: 'Use Vitest.',
      agentMemory: 'Verify sources.',
      history: [{ role: 'assistant', content: 'Earlier response' }],
      userContent: 'Research this topic.'
    });
    expect(result.messages[0]).toEqual({
      role: 'system',
      content: 'You are a research specialist.'
    });
    expect(result.messages[1].content).toContain('## Human LLM Wiki');
    expect(result.messages[1].content).toContain('Name: Ada');
    expect(result.messages[2].content).toContain('## Team Memory');
    expect(result.messages[2].content).toContain('## Agent Memory');
    expect(result.messages.at(-1)).toEqual({ role: 'user', content: 'Research this topic.' });
  });

  it('selects the newest history deterministically within the budget', () => {
    const history = Array.from({ length: 10 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `${index}: ${'x'.repeat(800)}`
    }));
    const result = assembleContext({
      identity: 'Focused agent',
      history,
      userContent: 'Current',
      contextWindow: 2_048,
      completionReserve: 512
    });
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budget);
    expect(result.messages.some((message) => message.content.startsWith('9:'))).toBe(true);
    expect(result.messages.some((message) => message.content.startsWith('0:'))).toBe(false);
  });

  it('fails instead of silently dropping required context', () => {
    expect(() =>
      assembleContext({
        identity: 'x'.repeat(10_000),
        history: [],
        userContent: 'Current',
        contextWindow: 2_048,
        completionReserve: 512
      })
    ).toThrow(/required identity/i);
  });

  it('keeps a contiguous newest-first window instead of cherry-picking older messages', () => {
    // An older short message must not jump the queue past a newer long one (US-1302).
    const history: ChatMessage[] = [
      { role: 'user', content: 'tiny-oldest' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: `huge ${'x'.repeat(8_000)}` },
      { role: 'assistant', content: 'a-huge' },
      { role: 'user', content: 'q-recent' },
      { role: 'assistant', content: 'recent answer' }
    ];
    const result = assembleContext({
      history,
      userContent: 'Current',
      contextWindow: 2_048,
      completionReserve: 512
    });
    const contents = result.messages.map((message) => message.content);
    expect(contents.some((content) => content.startsWith('huge'))).toBe(false);
    expect(contents).not.toContain('tiny-oldest');
    expect(contents).toContain('q-recent');
    expect(contents).toContain('recent answer');
    expect(result.droppedMessages).toBe(4);
  });

  it('never opens a truncated window on an assistant reply', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: `q1 ${'x'.repeat(8_000)}` },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' }
    ];
    const result = assembleContext({
      history,
      userContent: 'Current',
      contextWindow: 2_048,
      completionReserve: 512
    });
    const selected = result.messages.filter((message) => message.role !== 'system').slice(0, -1);
    // 'a1' fits but is discarded because its question did not.
    expect(selected).toEqual([
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' }
    ]);
    expect(result.droppedMessages).toBe(2);
  });

  it('reports every selected item with a stable id and token count', () => {
    const result = assembleContext({
      identity: 'Agent',
      teamMemory: 'Team notes',
      history: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'second' }
      ],
      userContent: 'Current'
    });
    expect(result.items.map((item) => item.id)).toEqual([
      'identity',
      'memory',
      'history:0',
      'history:1',
      'input'
    ]);
    expect(result.items.map((item) => item.kind)).toEqual([
      'identity',
      'memory',
      'history',
      'history',
      'input'
    ]);
    expect(result.items.every((item) => item.tokens > 0)).toBe(true);
    expect(result.items.reduce((total, item) => total + item.tokens, 0)).toBe(
      result.estimatedTokens
    );
    expect(result.items).toHaveLength(result.messages.length);
  });

  it('derives the completion reserve from the context window when none is supplied', () => {
    const small = assembleContext({ history: [], userContent: 'hi', contextWindow: 8_192 });
    expect(small).toMatchObject({ completionReserve: 1_024, budget: 7_168 });

    const large = assembleContext({ history: [], userContent: 'hi', contextWindow: 128_000 });
    expect(large).toMatchObject({ completionReserve: 4_096, budget: 123_904 });
  });

  it('clamps a context window below the supported floor', () => {
    const result = assembleContext({ history: [], userContent: 'hi', contextWindow: 10 });
    expect(result.contextWindow).toBe(2_048);
    expect(result.budget).toBeGreaterThan(0);
  });
});

describe('assembleContext budget enforcement (US-1302)', () => {
  /** Optional sections large enough that the required set overflows a 1,536-token budget. */
  function overflowing() {
    return {
      identity: 'Agent',
      runtimeInstructions: 'r'.repeat(2_400),
      llmWikiContext: 'w'.repeat(2_400),
      skills: [{ name: 'S', instructions: 's'.repeat(2_400) }],
      teamMemory: 'm'.repeat(2_400),
      history: [] as ChatMessage[],
      userContent: 'Current',
      contextWindow: 2_048,
      completionReserve: 512
    };
  }

  it('sheds the lowest-priority optional sections until the required set fits', () => {
    const result = assembleContext(overflowing());

    // Wiki first, then skills; curated memory and the policy text survive.
    expect(result.dropped.map((item) => item.id)).toEqual(['wiki', 'skills']);
    expect(result.items.map((item) => item.id)).toEqual(['identity', 'runtime', 'memory', 'input']);
    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budget);
    expect(result.dropped.every((item) => item.tokens > 0)).toBe(true);
  });

  it('sheds by fixed priority rather than by size, and does so deterministically', () => {
    // A tiny wiki still goes before a huge skills block: the order never depends on size.
    const input = {
      ...overflowing(),
      llmWikiContext: 'w',
      skills: [{ name: 'S', instructions: 's'.repeat(9_000) }]
    };
    const first = assembleContext(input);
    const second = assembleContext(input);

    expect(first.dropped.map((item) => item.id)).toEqual(['wiki', 'skills']);
    expect(second.dropped).toEqual(first.dropped);
    expect(second.items).toEqual(first.items);
    expect(second.messages).toEqual(first.messages);
  });

  it('never sheds identity or the current input, failing closed instead', () => {
    expect(() =>
      assembleContext({
        ...overflowing(),
        identity: 'i'.repeat(20_000)
      })
    ).toThrow(/required identity/i);
  });

  it('keeps everything when the budget is met exactly, and sheds at one token over', () => {
    // 'Agent' (6) + 'Current' (6) = 12 fixed tokens, leaving 1,524 of the 1,536 budget.
    const base = {
      identity: 'Agent',
      userContent: 'Current',
      contextWindow: 2_048,
      completionReserve: 512
    };
    const exact = assembleContext({
      ...base,
      history: [{ role: 'user', content: 'x'.repeat(6_080) }]
    });
    expect(exact.budget).toBe(1_536);
    expect(exact.estimatedTokens).toBe(exact.budget);
    expect(exact.droppedMessages).toBe(0);
    expect(exact.dropped).toEqual([]);

    const over = assembleContext({
      ...base,
      history: [{ role: 'user', content: 'x'.repeat(6_081) }]
    });
    expect(over.droppedMessages).toBe(1);
    expect(over.estimatedTokens).toBeLessThan(over.budget);
  });

  it('accepts required context that exactly fills the budget and rejects one token more', () => {
    const base = {
      userContent: 'Current',
      history: [] as ChatMessage[],
      contextWindow: 2_048,
      completionReserve: 512
    };
    // identity 1,530 tokens + input 6 = 1,536, exactly the budget.
    const exact = assembleContext({ ...base, identity: 'i'.repeat(6_104) });
    expect(exact.estimatedTokens).toBe(1_536);
    expect(exact.dropped).toEqual([]);

    expect(() => assembleContext({ ...base, identity: 'i'.repeat(6_105) })).toThrow(
      /required identity/i
    );
  });
});
