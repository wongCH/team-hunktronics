import { describe, expect, it } from 'vitest';
import { PRESET_LIMITS, type PromptPreset } from '@shared/types';
import {
  PROVIDER_PARAMETER_SUPPORT,
  clampChatParams,
  clampParameter,
  filterParamsForProvider,
  presetParams,
  presetPrompt,
  validatePromptPreset
} from './promptPresets';

function preset(overrides: Partial<PromptPreset> = {}): PromptPreset {
  return {
    id: 'preset-1',
    connectionId: 'connection-1',
    name: 'Terse',
    systemPrompt: 'Answer in one sentence.',
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  };
}

describe('clampParameter — untrusted numbers (US-601)', () => {
  it('clamps a finite value into its published bound instead of rejecting it', () => {
    expect(clampParameter('temperature', 9)).toBe(PRESET_LIMITS.maxTemperature);
    expect(clampParameter('temperature', -4)).toBe(PRESET_LIMITS.minTemperature);
    expect(clampParameter('topP', 1.5)).toBe(PRESET_LIMITS.maxTopP);
    expect(clampParameter('frequencyPenalty', -50)).toBe(PRESET_LIMITS.minPenalty);
    expect(clampParameter('presencePenalty', 50)).toBe(PRESET_LIMITS.maxPenalty);
  });

  it('passes an in-range value through unchanged', () => {
    expect(clampParameter('temperature', 0.7)).toBe(0.7);
    expect(clampParameter('topP', 0.9)).toBe(0.9);
  });

  it('truncates maxTokens to an integer within bounds', () => {
    expect(clampParameter('maxTokens', 1024.9)).toBe(1024);
    expect(clampParameter('maxTokens', 0)).toBe(PRESET_LIMITS.minMaxTokens);
    expect(clampParameter('maxTokens', 1e12)).toBe(PRESET_LIMITS.maxMaxTokens);
  });

  it('drops NaN and both infinities rather than forwarding them to a provider', () => {
    expect(clampParameter('temperature', Number.NaN)).toBeUndefined();
    expect(clampParameter('temperature', Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampParameter('temperature', Number.NEGATIVE_INFINITY)).toBeUndefined();
  });

  it('drops non-numeric payloads that JavaScript would otherwise coerce', () => {
    // Number(true) === 1 and Number([]) === 0, so these must be rejected by type, not by value.
    expect(clampParameter('temperature', true)).toBeUndefined();
    expect(clampParameter('temperature', false)).toBeUndefined();
    expect(clampParameter('temperature', [])).toBeUndefined();
    expect(clampParameter('temperature', {})).toBeUndefined();
    expect(clampParameter('temperature', 'hot')).toBeUndefined();
    expect(clampParameter('temperature', null)).toBeUndefined();
    expect(clampParameter('temperature', undefined)).toBeUndefined();
    expect(clampParameter('temperature', '')).toBeUndefined();
  });

  it('accepts a numeric string, since form inputs deliver strings', () => {
    expect(clampParameter('temperature', ' 0.5 ')).toBe(0.5);
  });
});

describe('clampChatParams — whole payloads (US-601)', () => {
  it('keeps only published keys and discards anything extra', () => {
    const params = clampChatParams({
      temperature: 0.4,
      topP: 0.8,
      apiKey: 'sk-live-should-never-survive',
      __proto__: { polluted: true },
      unknownKnob: 12
    });
    expect(params).toEqual({ temperature: 0.4, topP: 0.8 });
    expect('apiKey' in params).toBe(false);
    expect((params as Record<string, unknown>).unknownKnob).toBeUndefined();
  });

  it('returns an empty object for a non-object payload', () => {
    expect(clampChatParams(null)).toEqual({});
    expect(clampChatParams(undefined)).toEqual({});
    expect(clampChatParams('temperature=2')).toEqual({});
    expect(clampChatParams([1, 2, 3])).toEqual({});
  });

  it('omits a key entirely when its value is unusable, so provider defaults apply', () => {
    expect(clampChatParams({ temperature: Number.NaN, topP: 0.3 })).toEqual({ topP: 0.3 });
  });
});

describe('filterParamsForProvider — unsupported knobs are dropped (US-601)', () => {
  const full = {
    temperature: 0.5,
    topP: 0.9,
    maxTokens: 100,
    frequencyPenalty: 0.5,
    presencePenalty: 0.5
  };

  it('drops the penalties for Anthropic, which rejects unknown body fields', () => {
    expect(filterParamsForProvider('anthropic', full)).toEqual({
      temperature: 0.5,
      topP: 0.9,
      maxTokens: 100
    });
  });

  it('keeps the full OpenAI-family set', () => {
    expect(filterParamsForProvider('openai', full)).toEqual(full);
    expect(filterParamsForProvider('openai-compatible', full)).toEqual(full);
  });

  it('returns undefined when nothing survives, so callers pass no options object', () => {
    expect(filterParamsForProvider('anthropic', { frequencyPenalty: 1 })).toBeUndefined();
    expect(filterParamsForProvider('openai', {})).toBeUndefined();
    expect(filterParamsForProvider('openai', undefined)).toBeUndefined();
  });

  it('declares support for every provider type so no backend falls through silently', () => {
    for (const [providerType, supported] of Object.entries(PROVIDER_PARAMETER_SUPPORT)) {
      expect(supported.length, providerType).toBeGreaterThan(0);
    }
  });
});

describe('presetParams and presetPrompt (US-601)', () => {
  it('clamps and then filters, so a wild value cannot reach a provider', () => {
    const params = presetParams(
      preset({ temperature: 99, frequencyPenalty: 1 } as Partial<PromptPreset>),
      'anthropic'
    );
    expect(params).toEqual({ temperature: PRESET_LIMITS.maxTemperature });
  });

  it('returns undefined without a preset', () => {
    expect(presetParams(undefined, 'openai')).toBeUndefined();
    expect(presetPrompt(undefined)).toBeUndefined();
  });

  it('returns undefined for empty or whitespace-only prompt text', () => {
    expect(presetPrompt(preset({ systemPrompt: '' }))).toBeUndefined();
    expect(presetPrompt(preset({ systemPrompt: '   \n\t ' }))).toBeUndefined();
  });

  it('redacts a token pasted into prompt text', () => {
    const text = presetPrompt(preset({ systemPrompt: 'Use Bearer sk-live-9f8e7d6c5b4a3210 now' }));
    expect(text).toBeDefined();
    expect(text).not.toContain('sk-live-9f8e7d6c5b4a3210');
  });

  it('bounds prompt text to the published length', () => {
    const text = presetPrompt(
      preset({ systemPrompt: 'x'.repeat(PRESET_LIMITS.systemPromptLength + 500) })
    );
    expect(text?.length).toBe(PRESET_LIMITS.systemPromptLength);
  });
});

describe('validatePromptPreset — IPC boundary (US-601)', () => {
  const valid = {
    id: 'preset-1',
    connectionId: 'connection-1',
    name: 'Terse',
    systemPrompt: 'Answer briefly.',
    temperature: 0.3
  };

  it('accepts a well-formed payload and re-derives its parameters', () => {
    const result = validatePromptPreset(valid);
    expect(result.id).toBe('preset-1');
    expect(result.connectionId).toBe('connection-1');
    expect(result.name).toBe('Terse');
    expect(result.temperature).toBe(0.3);
    expect(result.updatedAt).toBeGreaterThan(0);
  });

  it('rejects a payload that is not a plain object', () => {
    expect(() => validatePromptPreset(null)).toThrow(/Invalid preset payload/);
    expect(() => validatePromptPreset('preset')).toThrow(/Invalid preset payload/);
    expect(() => validatePromptPreset([valid])).toThrow(/Invalid preset payload/);
  });

  it('requires an owning connection', () => {
    expect(() => validatePromptPreset({ ...valid, connectionId: '' })).toThrow(
      /must belong to a connection/
    );
    expect(() => validatePromptPreset({ ...valid, connectionId: 'c'.repeat(201) })).toThrow(
      /must belong to a connection/
    );
  });

  it('requires a bounded name', () => {
    expect(() => validatePromptPreset({ ...valid, name: '   ' })).toThrow(/name is required/);
    expect(() =>
      validatePromptPreset({ ...valid, name: 'n'.repeat(PRESET_LIMITS.nameLength + 1) })
    ).toThrow(/cannot exceed/);
  });

  it('rejects oversized prompt text instead of silently truncating at the boundary', () => {
    expect(() =>
      validatePromptPreset({
        ...valid,
        systemPrompt: 'x'.repeat(PRESET_LIMITS.systemPromptLength + 1)
      })
    ).toThrow(/cannot exceed/);
  });

  it('mints an id when one is absent', () => {
    const result = validatePromptPreset({ ...valid, id: undefined });
    expect(result.id).toBeTruthy();
    expect(result.id).not.toBe('preset-1');
  });

  it('never persists a credential smuggled in an extra field', () => {
    const result = validatePromptPreset({
      ...valid,
      apiKey: 'sk-live-9f8e7d6c5b4a3210',
      hasKey: true
    }) as unknown as Record<string, unknown>;
    expect(result.apiKey).toBeUndefined();
    expect(result.hasKey).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('sk-live-9f8e7d6c5b4a3210');
  });

  it('redacts a token pasted into the preset name, which the picker shows verbatim', () => {
    const result = validatePromptPreset({ ...valid, name: 'key sk-live-9f8e7d6c5b4a3210' });
    expect(result.name).not.toContain('sk-live-9f8e7d6c5b4a3210');
  });

  it('clamps hostile numbers rather than trusting the renderer', () => {
    const result = validatePromptPreset({
      ...valid,
      temperature: 1e9,
      topP: -5,
      maxTokens: Number.POSITIVE_INFINITY
    });
    expect(result.temperature).toBe(PRESET_LIMITS.maxTemperature);
    expect(result.topP).toBe(PRESET_LIMITS.minTopP);
    expect(result.maxTokens).toBeUndefined();
  });
});
