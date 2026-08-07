import { describe, expect, it } from 'vitest';
import { MIN_CONTEXT_WINDOW } from '@shared/types';
import { completionReserveFor, modelContextWindow, resolveContextBudget } from './modelBudgets';

describe('model context windows (US-1302)', () => {
  it('matches the longest model pattern rather than the first', () => {
    expect(modelContextWindow('gpt-4o-mini')).toBe(128_000);
    expect(modelContextWindow('gpt-4')).toBe(8_192);
    expect(modelContextWindow('gpt-3.5-turbo-0125')).toBe(16_384);
    expect(modelContextWindow('llama3.1:8b')).toBe(128_000);
    expect(modelContextWindow('llama3')).toBe(8_192);
  });

  it('normalises owner prefixes and ollama tags', () => {
    expect(modelContextWindow('meta-llama/llama-3.1-70b-instruct')).toBe(128_000);
    expect(modelContextWindow('qwen2.5-coder:14b')).toBe(32_768);
    expect(modelContextWindow('Claude-Sonnet-4')).toBe(200_000);
  });

  it('returns undefined for an unknown or empty model', () => {
    expect(modelContextWindow('some-unreleased-model')).toBeUndefined();
    expect(modelContextWindow('')).toBeUndefined();
    expect(modelContextWindow(null)).toBeUndefined();
  });
});

describe('context budget resolution (US-1302)', () => {
  it('prefers an explicit override over the model table', () => {
    const budget = resolveContextBudget({
      providerType: 'openai',
      model: 'gpt-4o',
      override: 24_000
    });
    expect(budget).toMatchObject({ contextWindow: 24_000, source: 'override' });
  });

  it('falls back to the model table, then to a conservative provider default', () => {
    expect(resolveContextBudget({ providerType: 'openai', model: 'gpt-4o' })).toMatchObject({
      contextWindow: 128_000,
      source: 'model'
    });
    expect(
      resolveContextBudget({ providerType: 'lm-studio', model: 'my-finetune-v3' })
    ).toMatchObject({ contextWindow: 8_192, source: 'provider-default' });
  });

  it('ignores an unusable override instead of trusting it', () => {
    for (const override of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveContextBudget({ providerType: 'openai', model: 'gpt-4o', override })
      ).toMatchObject({ contextWindow: 128_000, source: 'model' });
    }
  });

  it('clamps an override into the supported range', () => {
    expect(
      resolveContextBudget({ providerType: 'ollama', model: 'llama3', override: 10 }).contextWindow
    ).toBe(MIN_CONTEXT_WINDOW);
    expect(
      resolveContextBudget({ providerType: 'ollama', model: 'llama3', override: 9e9 }).contextWindow
    ).toBe(2_000_000);
  });

  it('falls back conservatively for an unknown model instead of throwing or assuming no limit', () => {
    for (const model of ['some-unreleased-model', '', null, undefined]) {
      const budget = resolveContextBudget({ model });
      expect(budget.source).toBe('provider-default');
      expect(budget.contextWindow).toBe(MIN_CONTEXT_WINDOW * 4);
      expect(Number.isFinite(budget.contextWindow)).toBe(true);
      expect(budget.completionReserve).toBeLessThan(budget.contextWindow);
    }
    // An unrecognised provider is treated the same way rather than trusted.
    expect(
      resolveContextBudget({ providerType: 'unknown-vendor' as never, model: 'mystery' })
    ).toMatchObject({ contextWindow: MIN_CONTEXT_WINDOW * 4, source: 'provider-default' });
  });

  it('scales the completion reserve with the window and clamps both ends', () => {
    expect(completionReserveFor(8_192)).toBe(1_024);
    expect(completionReserveFor(32_768)).toBe(4_096);
    expect(completionReserveFor(200_000)).toBe(4_096);
    expect(completionReserveFor(2_048)).toBe(1_024);
    // The reserve must always leave usable prompt room.
    for (const window of [2_048, 8_192, 16_384, 128_000]) {
      expect(completionReserveFor(window)).toBeLessThan(window);
    }
  });
});
