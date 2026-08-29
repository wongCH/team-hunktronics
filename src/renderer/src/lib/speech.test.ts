import { describe, expect, it, vi } from 'vitest';
import type { VoiceSpeech } from '@shared/types';
import { NO_NEURAL_PLAYBACK_MESSAGE, NeuralSpeechEngine, type AudioPlaybackHost } from './speech';

vi.mock('@/lib/api', () => ({ api: { voice: { speak: vi.fn() } } }));

/**
 * Backlog coverage: US-1502 hearing the agent reply — the neural engine.
 *
 * The properties pinned here are the ones the streaming reader depends on. It counts
 * outstanding passages to know when a reply has finished being heard, so a passage must
 * settle exactly once whether it played or failed; and a cancel must discard audio that is
 * already in flight, or a stopped reply would finish speaking anyway.
 */

/** Playback that reports back when told to, so ordering is deterministic. */
function host(): AudioPlaybackHost & { played: string[]; finish(): void; stopped: number } {
  const pending: (() => void)[] = [];
  return {
    played: [],
    stopped: 0,
    play(mediaType, data, onEnd) {
      this.played.push(data);
      pending.push(onEnd);
    },
    finish() {
      pending.shift()?.();
    },
    stop() {
      this.stopped += 1;
    }
  };
}

const ok = (data: string): VoiceSpeech => ({
  ok: true,
  mediaType: 'audio/mpeg',
  data,
  message: 'local'
});

/** Lets queued promise callbacks run. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('NeuralSpeechEngine (US-1502)', () => {
  it('plays one passage at a time, in order', async () => {
    const player = host();
    const engine = new NeuralSpeechEngine(player, ({ text }) => Promise.resolve(ok(text)));

    expect(engine.speak('first')).toBe(true);
    expect(engine.speak('second')).toBe(true);
    await flush();

    expect(player.played).toEqual(['first']);
    player.finish();
    await flush();
    expect(player.played).toEqual(['first', 'second']);
  });

  it('settles each passage exactly once so the reader can tell when speech ended', async () => {
    const player = host();
    const engine = new NeuralSpeechEngine(player, ({ text }) => Promise.resolve(ok(text)));
    const ended = vi.fn();

    engine.speak('hello', {}, ended);
    await flush();
    expect(ended).not.toHaveBeenCalled();
    player.finish();
    await flush();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('settles a passage the endpoint refused, and explains why', async () => {
    const player = host();
    const engine = new NeuralSpeechEngine(player, () =>
      Promise.resolve({ ok: false, mediaType: '', data: '', message: 'Speech failed. Offline.' })
    );
    const ended = vi.fn();

    engine.speak('hello', {}, ended);
    await flush();

    expect(ended).toHaveBeenCalledTimes(1);
    expect(player.played).toEqual([]);
    expect(engine.unavailableReason()).toBe('Speech failed. Offline.');
  });

  it('settles a passage whose request threw, rather than leaving the reply speaking', async () => {
    const player = host();
    const engine = new NeuralSpeechEngine(player, () => Promise.reject(new Error('boom')));
    const ended = vi.fn();

    engine.speak('hello', {}, ended);
    await flush();

    expect(ended).toHaveBeenCalledTimes(1);
    expect(engine.unavailableReason()).toContain('boom');
  });

  it('discards audio already in flight when cancelled', async () => {
    const player = host();
    const pending: ((value: VoiceSpeech) => void)[] = [];
    const engine = new NeuralSpeechEngine(
      player,
      () => new Promise<VoiceSpeech>((resolve) => pending.push(resolve))
    );

    engine.speak('hello');
    engine.speak('there');
    engine.cancel();
    pending[0]?.(ok('hello'));
    await flush();

    expect(player.played).toEqual([]);
    expect(player.stopped).toBe(1);
  });

  it('passes the chosen voice through, and speaks again after a cancel', async () => {
    const player = host();
    const seen: (string | null)[] = [];
    const engine = new NeuralSpeechEngine(player, ({ text, voice }) => {
      seen.push(voice);
      return Promise.resolve(ok(text));
    });

    engine.speak('hello', { voiceUri: 'bm_george' });
    await flush();
    engine.cancel();
    engine.speak('again', { voiceUri: 'af_heart' });
    await flush();

    expect(seen).toEqual(['bm_george', 'af_heart']);
  });

  it('refuses to speak at all where there is no way to play audio', () => {
    const engine = new NeuralSpeechEngine(null, () => Promise.resolve(ok('x')));
    expect(engine.speak('hello')).toBe(false);
    expect(engine.unavailableReason()).toBe(NO_NEURAL_PLAYBACK_MESSAGE);
  });

  it('says nothing for an empty passage', () => {
    const engine = new NeuralSpeechEngine(host(), () => Promise.resolve(ok('x')));
    expect(engine.speak('   ')).toBe(false);
  });
});
