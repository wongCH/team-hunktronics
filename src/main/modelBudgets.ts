import type { ProviderType } from '@shared/types';
import { MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW } from '@shared/types';

/**
 * Model-aware context budgets (US-1302).
 *
 * The published window of a model is an upper bound, not a target. Every value here is
 * deliberately at or below the vendor figure so that a mis-identified model under-fills
 * rather than overflows. An exact figure is only ever reached through an explicit
 * per-connection override.
 */

/** Ordered longest-pattern-first so `gpt-4o-mini` never matches a shorter `gpt-4` rule. */
const MODEL_WINDOWS: Array<{ pattern: string; window: number }> = [
  // OpenAI
  { pattern: 'gpt-3.5-turbo', window: 16_384 },
  { pattern: 'gpt-4-turbo', window: 128_000 },
  { pattern: 'gpt-4o-mini', window: 128_000 },
  { pattern: 'gpt-4o', window: 128_000 },
  { pattern: 'gpt-4.1', window: 128_000 },
  { pattern: 'gpt-5', window: 128_000 },
  { pattern: 'gpt-4', window: 8_192 },
  { pattern: 'o4-mini', window: 128_000 },
  { pattern: 'o3-mini', window: 128_000 },
  { pattern: 'o3', window: 128_000 },
  { pattern: 'o1', window: 128_000 },
  // Anthropic
  { pattern: 'claude-3', window: 200_000 },
  { pattern: 'claude-4', window: 200_000 },
  { pattern: 'claude-sonnet', window: 200_000 },
  { pattern: 'claude-opus', window: 200_000 },
  { pattern: 'claude-haiku', window: 200_000 },
  { pattern: 'claude-2', window: 100_000 },
  // Open-weight families commonly served by Ollama / LM Studio / OpenRouter / vLLM
  { pattern: 'llama-3.3', window: 128_000 },
  { pattern: 'llama-3.2', window: 128_000 },
  { pattern: 'llama-3.1', window: 128_000 },
  { pattern: 'llama3.3', window: 128_000 },
  { pattern: 'llama3.2', window: 128_000 },
  { pattern: 'llama3.1', window: 128_000 },
  { pattern: 'llama3', window: 8_192 },
  { pattern: 'llama-3', window: 8_192 },
  { pattern: 'llama-2', window: 4_096 },
  { pattern: 'llama2', window: 4_096 },
  { pattern: 'mixtral', window: 32_768 },
  { pattern: 'mistral-nemo', window: 128_000 },
  { pattern: 'mistral', window: 32_768 },
  { pattern: 'qwen3', window: 32_768 },
  { pattern: 'qwen2.5', window: 32_768 },
  { pattern: 'qwen2', window: 32_768 },
  { pattern: 'qwen', window: 32_768 },
  { pattern: 'gemma3', window: 128_000 },
  { pattern: 'gemma2', window: 8_192 },
  { pattern: 'gemma', window: 8_192 },
  { pattern: 'phi-4', window: 16_384 },
  { pattern: 'phi3', window: 128_000 },
  { pattern: 'phi-3', window: 128_000 },
  { pattern: 'deepseek-r1', window: 65_536 },
  { pattern: 'deepseek', window: 65_536 },
  { pattern: 'codellama', window: 16_384 },
  { pattern: 'gemini-3', window: 128_000 },
  { pattern: 'gemini-2', window: 128_000 },
  { pattern: 'gemini', window: 32_768 }
];

/**
 * Applied when the model id matches nothing above. Hosted catalogues have a known floor;
 * a locally served model can be anything, so those fall back hardest.
 */
const PROVIDER_FALLBACK: Record<ProviderType, number> = {
  openai: 16_384,
  anthropic: 100_000,
  'github-models': 8_192,
  copilot: 8_192,
  ollama: 8_192,
  'lm-studio': 8_192,
  'openai-compatible': 8_192
};

/** Absolute floor for a usable prompt, and the ceiling on any single override. */
const MIN_COMPLETION_RESERVE = 1_024;
const MAX_COMPLETION_RESERVE = 4_096;

export interface ContextBudget {
  contextWindow: number;
  completionReserve: number;
  /** Where `contextWindow` came from, recorded on the run snapshot for diagnostics. */
  source: 'override' | 'model' | 'provider-default';
}

function normalize(model: string): string {
  // Strip an `owner/` prefix (OpenRouter, GitHub Models) and a `:tag` suffix (Ollama).
  return model
    .toLowerCase()
    .replace(/^[^/]+\//, '')
    .split(':')[0]
    .trim();
}

/** Looks up the published window for a model id, or undefined when the family is unknown. */
export function modelContextWindow(model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  const normalized = normalize(model);
  if (!normalized) return undefined;
  let best: { pattern: string; window: number } | undefined;
  for (const entry of MODEL_WINDOWS) {
    if (!normalized.includes(entry.pattern)) continue;
    if (!best || entry.pattern.length > best.pattern.length) best = entry;
  }
  return best?.window;
}

/**
 * Reserve enough room for the answer without spending a small window on it: one eighth of
 * the window, clamped to [1k, 4k] tokens.
 */
export function completionReserveFor(contextWindow: number): number {
  return Math.min(
    MAX_COMPLETION_RESERVE,
    Math.max(MIN_COMPLETION_RESERVE, Math.floor(contextWindow / 8))
  );
}

/** Resolves the budget for a run: explicit override, then model table, then provider floor. */
export function resolveContextBudget(input: {
  providerType?: ProviderType;
  model?: string | null;
  /** Per-connection override; ignored when absent or not a finite positive number. */
  override?: number | null;
}): ContextBudget {
  const override =
    typeof input.override === 'number' && Number.isFinite(input.override) && input.override > 0
      ? Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, Math.trunc(input.override)))
      : undefined;
  const fromModel = modelContextWindow(input.model);
  const fallback =
    (input.providerType && PROVIDER_FALLBACK[input.providerType]) ?? MIN_CONTEXT_WINDOW * 4;

  const contextWindow = override ?? fromModel ?? fallback;
  return {
    contextWindow,
    completionReserve: completionReserveFor(contextWindow),
    source: override ? 'override' : fromModel ? 'model' : 'provider-default'
  };
}
