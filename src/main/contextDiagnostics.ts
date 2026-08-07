import type {
  ContextItemDiagnostic,
  ContextKindDiagnostic,
  ContextPassDiagnostic,
  ContextRunDiagnostic,
  ContextItemKind,
  RunContextSnapshot
} from '@shared/types';

/**
 * Local, read-only diagnostics for context selection (US-1305).
 *
 * Everything here is derived from the per-pass snapshots that `Store.listContextSnapshots`
 * already persists. Those rows carry item identifiers and token counts only — never prompt
 * text, memory content, wiki content, or credentials — so a diagnostic can explain *why* an
 * item was kept or shed without ever reproducing what it said. The `reason` strings below
 * are a closed set of fixed phrases for the same reason: nothing derived from model or tool
 * output is interpolated into them.
 */

const REASONS: Record<ContextItemDiagnostic['disposition'], string> = {
  included: 'Selected by the trusted assembler and sent in this pass.',
  'dropped-budget':
    'Shed by the fixed optional-section drop order so the required identity and current input fit the token budget.',
  'dropped-window':
    'Older turns outside the packed history window. The raw messages are unchanged in the conversation.'
};

/** Synthetic id for the truncated history prefix, which a snapshot records only as a count. */
export const TRUNCATED_HISTORY_ID = 'history:truncated';

function emptyKind(kind: ContextItemKind): ContextKindDiagnostic {
  return { kind, includedItems: 0, includedTokens: 0, droppedItems: 0, droppedTokens: 0 };
}

/** Explains one assembly pass: per-item disposition plus per-category token totals. */
export function diagnosePass(snapshot: RunContextSnapshot, seq: number): ContextPassDiagnostic {
  const items: ContextItemDiagnostic[] = [
    ...snapshot.items.map((item) => ({
      id: item.id,
      kind: item.kind,
      tokens: item.tokens,
      disposition: 'included' as const,
      reason: REASONS.included
    })),
    ...(snapshot.dropped ?? []).map((item) => ({
      id: item.id,
      kind: item.kind,
      tokens: item.tokens,
      disposition: 'dropped-budget' as const,
      reason: REASONS['dropped-budget']
    }))
  ];
  if (snapshot.droppedMessages > 0) {
    // Truncated history has no per-item rows by design (US-1302): it is exactly
    // `history:0..droppedMessages-1`, so it is reported as one bounded entry instead of
    // growing the record with conversation length. Its token cost was never measured, so
    // it is reported as 0 rather than guessed.
    items.push({
      id: TRUNCATED_HISTORY_ID,
      kind: 'history',
      tokens: 0,
      disposition: 'dropped-window',
      reason: REASONS['dropped-window']
    });
  }

  const byKind = new Map<ContextItemKind, ContextKindDiagnostic>();
  for (const item of items) {
    const entry = byKind.get(item.kind) ?? emptyKind(item.kind);
    if (item.disposition === 'included') {
      entry.includedItems += 1;
      entry.includedTokens += item.tokens;
    } else {
      entry.droppedItems += 1;
      entry.droppedTokens += item.tokens;
    }
    byKind.set(item.kind, entry);
  }

  return {
    stage: snapshot.stage,
    seq,
    contextWindow: snapshot.contextWindow,
    completionReserve: snapshot.completionReserve,
    budget: snapshot.budget,
    estimatedTokens: snapshot.estimatedTokens,
    utilization:
      snapshot.budget > 0
        ? Math.round((snapshot.estimatedTokens / snapshot.budget) * 1e4) / 1e4
        : 0,
    droppedMessages: snapshot.droppedMessages,
    byKind: [...byKind.values()],
    items
  };
}

/** Explains every assembly pass recorded for a run, oldest first. */
export function diagnoseRunContext(
  runId: string,
  snapshots: readonly RunContextSnapshot[]
): ContextRunDiagnostic {
  const passes = snapshots.map((snapshot, index) => diagnosePass(snapshot, index));
  return {
    runId,
    passes,
    totalPasses: passes.length,
    totalEstimatedTokens: passes.reduce((total, pass) => total + pass.estimatedTokens, 0),
    totalDroppedItems: passes.reduce(
      (total, pass) =>
        total + pass.items.filter((item) => item.disposition === 'dropped-budget').length,
      0
    ),
    totalDroppedMessages: passes.reduce((total, pass) => total + pass.droppedMessages, 0)
  };
}
