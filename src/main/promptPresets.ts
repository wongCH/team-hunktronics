import { randomUUID } from 'crypto';
import type { ChatParams, PromptPreset, ProviderType } from '@shared/types';
import { PRESET_LIMITS } from '@shared/types';
import { redact } from './mcpService';

/**
 * Per-connection prompt and parameter presets (US-601).
 *
 * Trust model, in one place so it cannot drift:
 *
 * 1. A preset is *user data*, never authority. `presetPrompt()` returns plain text that the
 *    assembler appends as a **user-role** turn after every main-owned system section, so a
 *    preset can shape a reply but can never displace the agent soul, managed memory, the
 *    LLM wiki, or the runtime policy block.
 * 2. Every number crossing the IPC boundary is re-derived here. The renderer's value is
 *    treated as an arbitrary `unknown`: `NaN`, `Infinity`, negatives, strings, booleans,
 *    objects, and out-of-range magnitudes are either clamped into the published bound or
 *    dropped. Nothing is forwarded verbatim.
 * 3. Providers disagree about which sampling knobs exist. `filterParamsForProvider` keeps
 *    only the fields a given backend actually accepts, so an unsupported field is dropped
 *    instead of being posted blindly (Anthropic, for example, rejects an unknown body field
 *    with HTTP 400 and would fail the whole run).
 * 4. A preset never carries a credential. Prompt text is passed through `redact()` before it
 *    is persisted, echoed back to the renderer, or assembled into a prompt.
 */

/** Sampling fields each backend accepts. Anything absent here is dropped before the call. */
const OPENAI_FAMILY: ReadonlyArray<keyof ChatParams> = [
  'temperature',
  'topP',
  'maxTokens',
  'frequencyPenalty',
  'presencePenalty'
];

export const PROVIDER_PARAMETER_SUPPORT: Record<ProviderType, ReadonlyArray<keyof ChatParams>> = {
  openai: OPENAI_FAMILY,
  'openai-compatible': OPENAI_FAMILY,
  'lm-studio': OPENAI_FAMILY,
  'github-models': OPENAI_FAMILY,
  copilot: OPENAI_FAMILY,
  // Ollama exposes the penalties as `options.frequency_penalty` / `options.presence_penalty`.
  ollama: OPENAI_FAMILY,
  // The Anthropic Messages API has no frequency/presence penalty and rejects unknown
  // top-level body fields, so those two are dropped rather than forwarded.
  anthropic: ['temperature', 'topP', 'maxTokens']
};

interface NumericBound {
  min: number;
  max: number;
  integer?: boolean;
}

const PARAMETER_BOUNDS: Record<keyof ChatParams, NumericBound> = {
  temperature: { min: PRESET_LIMITS.minTemperature, max: PRESET_LIMITS.maxTemperature },
  topP: { min: PRESET_LIMITS.minTopP, max: PRESET_LIMITS.maxTopP },
  maxTokens: { min: PRESET_LIMITS.minMaxTokens, max: PRESET_LIMITS.maxMaxTokens, integer: true },
  frequencyPenalty: { min: PRESET_LIMITS.minPenalty, max: PRESET_LIMITS.maxPenalty },
  presencePenalty: { min: PRESET_LIMITS.minPenalty, max: PRESET_LIMITS.maxPenalty }
};

const PARAMETER_KEYS = Object.keys(PARAMETER_BOUNDS) as Array<keyof ChatParams>;

/**
 * Coerces one renderer-supplied value into its published range, or `undefined` when the
 * value carries no usable number.
 *
 * `undefined` means "the provider default applies"; it is never substituted with a midpoint,
 * because silently inventing a sampling value is worse than letting the backend decide.
 * A finite but out-of-range number is clamped rather than rejected so that a stale preset
 * (or a UI that offered a wider slider in an earlier build) still runs.
 */
export function clampParameter(key: keyof ChatParams, value: unknown): number | undefined {
  const bound = PARAMETER_BOUNDS[key];
  if (value === undefined || value === null || value === '') return undefined;
  // Booleans and arrays coerce to numbers in JavaScript (`Number(true) === 1`,
  // `Number([]) === 0`), which would let a non-numeric payload set a real value.
  if (typeof value === 'boolean') return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) return undefined;
  const clamped = Math.min(bound.max, Math.max(bound.min, parsed));
  return bound.integer ? Math.trunc(clamped) : clamped;
}

/** Re-derives every sampling field from an untrusted payload. Unknown keys are discarded. */
export function clampChatParams(input: unknown): ChatParams {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const source = input as Record<string, unknown>;
  const out: ChatParams = {};
  for (const key of PARAMETER_KEYS) {
    const value = clampParameter(key, source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Drops the fields `providerType` does not accept. Returns `undefined` when nothing is left
 * so callers keep passing `undefined` to providers rather than an empty options object.
 */
export function filterParamsForProvider(
  providerType: ProviderType,
  params: ChatParams | undefined
): ChatParams | undefined {
  if (!params) return undefined;
  const supported = PROVIDER_PARAMETER_SUPPORT[providerType] ?? [];
  const out: ChatParams = {};
  for (const key of supported) {
    const value = params[key];
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The clamped, provider-filtered parameters a preset contributes to a run. */
export function presetParams(
  preset: PromptPreset | undefined,
  providerType: ProviderType
): ChatParams | undefined {
  if (!preset) return undefined;
  return filterParamsForProvider(providerType, clampChatParams(preset));
}

/**
 * The user-level prompt text a preset contributes, already redacted and bounded.
 *
 * Returns `undefined` for an empty preset so the assembler adds no message at all.
 */
export function presetPrompt(preset: PromptPreset | undefined): string | undefined {
  const text = preset?.systemPrompt?.trim();
  if (!text) return undefined;
  return redact(text).slice(0, PRESET_LIMITS.systemPromptLength);
}

/**
 * Validates an IPC preset payload, mirroring `validateTask` / `validateProject` /
 * `validateConversation` in `ipc.ts`.
 *
 * Only the published fields survive: an attacker-supplied `apiKey`, `hasKey`, or any other
 * extra property is dropped on the floor rather than persisted next to the connection.
 */
export function validatePromptPreset(input: unknown): PromptPreset {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid preset payload.');
  }
  const value = input as Record<string, unknown>;
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();
  if (id.length > 200) throw new Error('Invalid preset id.');
  const connectionId = typeof value.connectionId === 'string' ? value.connectionId.trim() : '';
  if (!connectionId || connectionId.length > 200) {
    throw new Error('A preset must belong to a connection.');
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) throw new Error('A preset name is required.');
  if (name.length > PRESET_LIMITS.nameLength) {
    throw new Error(`A preset name cannot exceed ${PRESET_LIMITS.nameLength} characters.`);
  }
  const rawPrompt = typeof value.systemPrompt === 'string' ? value.systemPrompt : '';
  if (rawPrompt.length > PRESET_LIMITS.systemPromptLength) {
    throw new Error(
      `Preset prompt text cannot exceed ${PRESET_LIMITS.systemPromptLength} characters.`
    );
  }
  const now = Date.now();
  const createdAt =
    typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : now;
  return {
    id,
    connectionId,
    // Names are shown verbatim in the picker, so a pasted credential is redacted here too.
    name: redact(name).slice(0, PRESET_LIMITS.nameLength),
    systemPrompt: redact(rawPrompt.trim()).slice(0, PRESET_LIMITS.systemPromptLength),
    ...clampChatParams(value),
    createdAt,
    updatedAt: now
  };
}
