import { describe, expect, it } from 'vitest';
import type {
  ChatMessage,
  DurableContextItem,
  RunContextSnapshot,
  RunContextStage
} from '@shared/types';
import { TRUNCATED_HISTORY_ID, diagnosePass, diagnoseRunContext } from './contextDiagnostics';
import { assembleContext, type ContextAssemblyResult } from './contextAssembler';
import { renderDurableContext, selectDurableContext, supersede } from './durableContext';

/**
 * Backlog coverage: US-1305 context selection evaluation and diagnostics.
 *
 * Two halves. The first proves that the reason an item was kept or shed is derivable from
 * the persisted snapshot alone — those rows carry ids and token counts only, never prompt
 * text — and that the explanations come from a closed set of fixed phrases. The second is
 * the repeatable evaluation harness over 10, 50, 100, and 500-turn fixtures, measuring
 * isolation, designated-fact recall, corrections, prompt tokens, and assembly latency.
 */

const FIXTURE_SIZES = [10, 50, 100, 500] as const;

function snapshot(overrides: Partial<RunContextSnapshot> = {}): RunContextSnapshot {
  return {
    runId: 'run-1',
    stage: 'initial',
    contextWindow: 8_192,
    completionReserve: 1_024,
    budget: 7_168,
    estimatedTokens: 3_584,
    droppedMessages: 0,
    createdAt: 10,
    items: [
      { id: 'identity', kind: 'identity', tokens: 100 },
      { id: 'history:8', kind: 'history', tokens: 60 },
      { id: 'input', kind: 'input', tokens: 20 }
    ],
    dropped: [],
    ...overrides
  };
}

/** Mirrors `RunService.persistContext`, so the harness diagnoses exactly what is stored. */
function persist(
  runId: string,
  stage: RunContextStage,
  result: ContextAssemblyResult
): RunContextSnapshot {
  return {
    runId,
    stage,
    contextWindow: result.contextWindow,
    completionReserve: result.completionReserve,
    budget: result.budget,
    estimatedTokens: result.estimatedTokens,
    droppedMessages: result.droppedMessages,
    createdAt: 0,
    items: result.items.map((entry) => ({ ...entry })),
    dropped: result.dropped.map((entry) => ({ ...entry }))
  };
}

describe('diagnosePass (US-1305)', () => {
  it('explains why each item was included or shed, from the snapshot alone', () => {
    const pass = diagnosePass(
      snapshot({
        droppedMessages: 4,
        dropped: [
          { id: 'wiki', kind: 'wiki', tokens: 900 },
          { id: 'durable', kind: 'durable', tokens: 250 }
        ]
      }),
      0
    );

    expect(pass.items.map((entry) => [entry.id, entry.disposition])).toEqual([
      ['identity', 'included'],
      ['history:8', 'included'],
      ['input', 'included'],
      ['wiki', 'dropped-budget'],
      ['durable', 'dropped-budget'],
      [TRUNCATED_HISTORY_ID, 'dropped-window']
    ]);
    expect(pass.items.find((entry) => entry.id === 'durable')?.reason).toMatch(
      /fixed optional-section drop order/i
    );
    expect(pass.items.find((entry) => entry.id === TRUNCATED_HISTORY_ID)?.reason).toMatch(
      /raw messages are unchanged/i
    );
  });

  it('omits the truncated-history entry when the whole window was kept', () => {
    const pass = diagnosePass(snapshot({ droppedMessages: 0 }), 0);
    expect(pass.items.some((entry) => entry.id === TRUNCATED_HISTORY_ID)).toBe(false);
  });

  it('reports truncated history as one bounded entry rather than one row per turn', () => {
    const pass = diagnosePass(snapshot({ droppedMessages: 480 }), 0);
    const truncated = pass.items.filter((entry) => entry.disposition === 'dropped-window');
    expect(truncated).toHaveLength(1);
    // Its cost was never measured, so it is reported as 0 rather than guessed.
    expect(truncated[0].tokens).toBe(0);
    expect(pass.droppedMessages).toBe(480);
  });

  it('totals tokens per category', () => {
    const pass = diagnosePass(
      snapshot({
        items: [
          { id: 'identity', kind: 'identity', tokens: 100 },
          { id: 'history:1', kind: 'history', tokens: 60 },
          { id: 'history:2', kind: 'history', tokens: 40 }
        ],
        dropped: [{ id: 'skills', kind: 'skills', tokens: 500 }]
      }),
      2
    );

    expect(pass.seq).toBe(2);
    expect(pass.byKind).toEqual([
      {
        kind: 'identity',
        includedItems: 1,
        includedTokens: 100,
        droppedItems: 0,
        droppedTokens: 0
      },
      { kind: 'history', includedItems: 2, includedTokens: 100, droppedItems: 0, droppedTokens: 0 },
      { kind: 'skills', includedItems: 0, includedTokens: 0, droppedItems: 1, droppedTokens: 500 }
    ]);
  });

  it('reports utilization against the usable budget without dividing by zero', () => {
    expect(diagnosePass(snapshot({ budget: 7_168, estimatedTokens: 3_584 }), 0).utilization).toBe(
      0.5
    );
    expect(diagnosePass(snapshot({ budget: 0, estimatedTokens: 10 }), 0).utilization).toBe(0);
  });

  it('tolerates a legacy snapshot with no dropped rows', () => {
    const legacy = snapshot();
    delete (legacy as { dropped?: unknown }).dropped;
    expect(diagnosePass(legacy, 0).items.every((entry) => entry.disposition === 'included')).toBe(
      true
    );
  });

  it('never surfaces prompt text: every reason comes from a fixed closed set', () => {
    const pass = diagnosePass(
      snapshot({
        droppedMessages: 2,
        items: [{ id: 'identity', kind: 'identity', tokens: 10 }],
        dropped: [{ id: 'memory', kind: 'memory', tokens: 20 }]
      }),
      0
    );
    const reasons = new Set(pass.items.map((entry) => entry.reason));
    expect(reasons.size).toBe(3);
    for (const reason of reasons) {
      expect(reason).toMatch(/^[\w ,.\-']+$/);
    }
  });
});

describe('diagnoseRunContext (US-1305)', () => {
  it('explains every recorded pass oldest first and totals the run', () => {
    const diagnostic = diagnoseRunContext('run-7', [
      snapshot({ stage: 'initial', estimatedTokens: 1_000, droppedMessages: 3 }),
      snapshot({
        stage: 'tool-round',
        estimatedTokens: 1_500,
        dropped: [{ id: 'wiki', kind: 'wiki', tokens: 400 }]
      }),
      snapshot({ stage: 'synthesis', estimatedTokens: 2_000 })
    ]);

    expect(diagnostic.runId).toBe('run-7');
    expect(diagnostic.passes.map((pass) => pass.stage)).toEqual([
      'initial',
      'tool-round',
      'synthesis'
    ]);
    expect(diagnostic.passes.map((pass) => pass.seq)).toEqual([0, 1, 2]);
    expect(diagnostic).toMatchObject({
      totalPasses: 3,
      totalEstimatedTokens: 4_500,
      totalDroppedItems: 1,
      totalDroppedMessages: 3
    });
  });

  it('returns an empty, non-throwing diagnostic for a run with no snapshots', () => {
    expect(diagnoseRunContext('run-missing', [])).toEqual({
      runId: 'run-missing',
      passes: [],
      totalPasses: 0,
      totalEstimatedTokens: 0,
      totalDroppedItems: 0,
      totalDroppedMessages: 0
    });
  });
});

describe('context selection evaluation (US-1305)', () => {
  /** Deterministic fixtures: identical inputs always produce an identical prompt. */
  function turns(count: number): ChatMessage[] {
    return Array.from({ length: count }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `turn ${index}: ${'filler '.repeat(20)}`
    }));
  }

  function fact(
    conversationId: string,
    index: number,
    overrides: Partial<DurableContextItem> = {}
  ): DurableContextItem {
    return {
      id: `${conversationId}-fact-${index}`,
      conversationId,
      agentId: null,
      scope: 'conversation',
      kind: 'fact',
      content: `DESIGNATED-${conversationId}-${index} is the recorded value.`,
      importance: 4,
      confidence: 0.9,
      sources: [{ kind: 'message', ref: `m-${index}`, seq: index }],
      supersedes: null,
      supersededBy: null,
      status: 'active',
      expiresAt: null,
      createdAt: index,
      updatedAt: index,
      ...overrides
    };
  }

  function assemble(
    conversationId: string,
    turnCount: number,
    items: DurableContextItem[],
    contextWindow = 32_768
  ): ContextAssemblyResult {
    return assembleContext({
      identity: 'You are a research specialist.',
      runtimeInstructions: '## Runtime authorization\nAutonomy mode: draft',
      durableContext: renderDurableContext(selectDurableContext(items, { conversationId })),
      history: turns(turnCount),
      userContent: 'What did we decide?',
      contextWindow
    });
  }

  it.each(FIXTURE_SIZES)('keeps a %i-turn prompt inside the token budget', (size) => {
    const items = Array.from({ length: 10 }, (_, index) => fact('conv-1', index));
    const result = assemble('conv-1', size, items);
    const pass = diagnosePass(persist('run-eval', 'initial', result), 0);

    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budget);
    expect(pass.utilization).toBeLessThanOrEqual(1);
    // Identity and the current input are required and are present at every fixture size.
    expect(pass.items.filter((entry) => entry.kind === 'identity')).toEqual([
      expect.objectContaining({ disposition: 'included' })
    ]);
    expect(pass.items.filter((entry) => entry.kind === 'input')).toEqual([
      expect.objectContaining({ disposition: 'included' })
    ]);
  });

  it.each(FIXTURE_SIZES)(
    'makes the disposition of every %i-turn item derivable from the snapshot',
    (size) => {
      const items = Array.from({ length: 10 }, (_, index) => fact('conv-1', index));
      // A deliberately small window so shedding and history truncation both occur.
      const result = assemble('conv-1', size, items, 2_048);
      const stored = persist('run-eval', 'initial', result);
      const pass = diagnosePass(stored, 0);

      const accounted = pass.items.filter((entry) => entry.id !== TRUNCATED_HISTORY_ID);
      expect(accounted).toHaveLength(stored.items.length + stored.dropped.length);
      expect(accounted.every((entry) => entry.reason.length > 0)).toBe(true);
      expect(
        pass.items
          .filter((entry) => entry.disposition === 'dropped-budget')
          .map((entry) => entry.id)
      ).toEqual(result.dropped.map((entry) => entry.id));
      expect(pass.items.some((entry) => entry.id === TRUNCATED_HISTORY_ID)).toBe(
        result.droppedMessages > 0
      );
    }
  );

  it('recalls at least 95 percent of designated facts across a 100-turn conversation', () => {
    const designated = Array.from({ length: 20 }, (_, index) => fact('conv-1', index));
    const result = assemble('conv-1', 100, designated);
    const prompt = result.messages.map((message) => message.content).join('\n');

    const recalled = designated.filter((entry) =>
      prompt.includes(`DESIGNATED-conv-1-${entry.id.split('-').at(-1)}`)
    );
    expect(recalled.length / designated.length).toBeGreaterThanOrEqual(0.95);
    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budget);
  });

  it('isolates one conversation from another', () => {
    const mixed = [
      ...Array.from({ length: 5 }, (_, index) => fact('conv-1', index)),
      ...Array.from({ length: 5 }, (_, index) => fact('conv-2', index)),
      fact('conv-2', 9, { scope: 'global' }),
      fact('conv-2', 8, { scope: 'agent', agentId: 'agent-1' })
    ];
    const prompt = assemble('conv-1', 50, mixed)
      .messages.map((message) => message.content)
      .join('\n');

    expect(prompt).toContain('DESIGNATED-conv-1-0');
    expect(prompt).not.toContain('DESIGNATED-conv-2');
  });

  it('stops injecting a corrected value once the correction is recorded', () => {
    const original = fact('conv-1', 0, { content: 'RELEASE-DATE is Tuesday.' });
    const others = Array.from({ length: 5 }, (_, index) => fact('conv-1', index + 1));
    const correction = fact('conv-1', 99, {
      id: 'conv-1-fact-99',
      kind: 'correction',
      content: 'RELEASE-DATE is Thursday.',
      supersedes: original.id,
      createdAt: 900,
      updatedAt: 900
    });

    const before = assemble('conv-1', 50, [original, ...others])
      .messages.map((message) => message.content)
      .join('\n');
    expect(before).toContain('RELEASE-DATE is Tuesday.');

    const { superseded } = supersede([original, ...others], correction, 900);
    const after = assemble('conv-1', 50, [...superseded, ...others, correction])
      .messages.map((message) => message.content)
      .join('\n');

    expect(after).toContain('RELEASE-DATE is Thursday.');
    expect(after).not.toContain('RELEASE-DATE is Tuesday.');
  });

  it.each(FIXTURE_SIZES)('assembles a %i-turn prompt well inside the latency budget', (size) => {
    const items = Array.from({ length: 20 }, (_, index) => fact('conv-1', index));
    const started = performance.now();
    for (let iteration = 0; iteration < 10; iteration += 1) assemble('conv-1', size, items);
    const perAssembly = (performance.now() - started) / 10;
    // Assembly is pure string work in the main process; a generous ceiling still catches an
    // accidental quadratic without making the gate flaky on a loaded machine.
    expect(perAssembly).toBeLessThan(250);
  });

  it('produces byte-identical prompts and diagnostics for identical inputs', () => {
    const items = Array.from({ length: 20 }, (_, index) => fact('conv-1', index));
    const first = assemble('conv-1', 100, items, 2_048);
    const second = assemble('conv-1', 100, items, 2_048);

    expect(second.messages).toEqual(first.messages);
    expect(second.dropped).toEqual(first.dropped);
    expect(
      diagnoseRunContext('run-a', [persist('run-a', 'initial', first)]).passes[0].items
    ).toEqual(diagnoseRunContext('run-a', [persist('run-a', 'initial', second)]).passes[0].items);
  });
});
