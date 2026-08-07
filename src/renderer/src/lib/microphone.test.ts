import { afterEach, describe, expect, it, vi } from 'vitest';
import { HANDS_FREE } from '@shared/voice';
import {
  MicrophoneCapture,
  SilenceWatcher,
  browserLevelHost,
  type AudioLevelMeter,
  type BlobLike,
  type LevelHost,
  type MediaRecorderLike,
  type MediaStreamLike,
  type RecorderHost
} from './microphone';

/**
 * Backlog coverage: US-1503 hands-free conversation.
 *
 * Silence detection is the one piece of the loop that decides, unsupervised, that a person
 * has stopped talking. Getting it wrong cuts a user off mid-sentence or never ends the
 * turn at all, so it is driven here sample by sample with no audio and no real time.
 *
 * The capture tests pin the other half: whatever ends a turn, every track is released and
 * the level meter is closed, because an open microphone with nothing watching it is the
 * exact state the recording indicator exists to make impossible.
 */

function levels(watcher: SilenceWatcher, samples: number[], startAt = 0): number | null {
  let at = startAt;
  for (const level of samples) {
    if (watcher.observe(level, at)) return at;
    at += HANDS_FREE.sampleMs;
  }
  return null;
}

/** Enough loud samples to clear `minSpeechMs`, then the requested run of silence. */
function speechThenSilence(silentMs: number): number[] {
  const loud = Math.ceil(HANDS_FREE.minSpeechMs / HANDS_FREE.sampleMs) + 1;
  const quiet = Math.ceil(silentMs / HANDS_FREE.sampleMs);
  return [...Array(loud).fill(0.4), ...Array(quiet).fill(0)];
}

describe('silence detection (US-1503)', () => {
  it('ends the turn after speech is followed by sustained silence', () => {
    const watcher = new SilenceWatcher();
    // The lead-in is spent on speech, so only the silence hold decides the ending.
    const ended = levels(watcher, speechThenSilence(HANDS_FREE.silenceHoldMs + 500));

    expect(ended).not.toBeNull();
  });

  it('does not end the turn on a pause shorter than the hold', () => {
    const watcher = new SilenceWatcher();

    expect(levels(watcher, speechThenSilence(HANDS_FREE.silenceHoldMs - 300))).toBeNull();
  });

  it('keeps waiting when nothing was ever said, rather than sending an empty turn', () => {
    const watcher = new SilenceWatcher();
    const quiet = Array(200).fill(0);

    expect(levels(watcher, quiet)).toBeNull();
    expect(watcher.heardSpeech).toBe(false);
  });

  it('ignores silence during the lead-in, so opening the microphone cannot end a turn', () => {
    const watcher = new SilenceWatcher();
    // A single blip is below `minSpeechMs`, so the long silence that follows it is not a turn.
    const blip = [0.5, ...Array(Math.ceil(HANDS_FREE.leadInMs / HANDS_FREE.sampleMs) + 40).fill(0)];

    expect(levels(watcher, blip)).toBeNull();
  });

  it('restarts the silence clock when the speaker carries on after a pause', () => {
    const watcher = new SilenceWatcher();
    const nearly = Math.ceil((HANDS_FREE.silenceHoldMs - 200) / HANDS_FREE.sampleMs);
    const samples = [
      ...speechThenSilence(0),
      ...Array(nearly).fill(0),
      0.5,
      ...Array(nearly).fill(0)
    ];

    expect(levels(watcher, samples)).toBeNull();
  });

  it('reports the turn ending exactly once', () => {
    const watcher = new SilenceWatcher();
    const samples = speechThenSilence(HANDS_FREE.silenceHoldMs + 500);
    let endings = 0;
    let at = 0;
    for (const level of [...samples, ...Array(20).fill(0)]) {
      if (watcher.observe(level, at)) endings += 1;
      at += HANDS_FREE.sampleMs;
    }

    expect(endings).toBe(1);
  });

  it('treats a level at the threshold as silence, not speech', () => {
    const watcher = new SilenceWatcher();
    const samples = [
      ...Array(Math.ceil(HANDS_FREE.minSpeechMs / HANDS_FREE.sampleMs) + 1).fill(
        HANDS_FREE.silenceLevel
      ),
      ...Array(40).fill(0)
    ];

    expect(levels(watcher, samples)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Capture wiring
// ---------------------------------------------------------------------------

class FakeRecorder implements MediaRecorderLike {
  mimeType = 'audio/webm;codecs=opus';
  started = false;
  ondataavailable: ((event: { data: BlobLike }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  start(): void {
    this.started = true;
  }

  stop(): void {
    this.started = false;
    this.onstop?.();
  }
}

function fakeStream(): MediaStreamLike & { stopped: number } {
  let stopped = 0;
  return {
    getTracks: () => [{ stop: () => (stopped += 1) }],
    get stopped() {
      return stopped;
    }
  } as MediaStreamLike & { stopped: number };
}

function fakeHost(recorder: FakeRecorder, stream: MediaStreamLike): RecorderHost {
  return {
    getUserMedia: async () => stream,
    preferredType: () => 'audio/webm',
    createRecorder: () => recorder
  };
}

/** A meter whose level is whatever the test last set, and that records being closed. */
function fakeMeter(): AudioLevelMeter & { current: number; closed: boolean } {
  const meter = {
    current: 0,
    closed: false,
    level: () => meter.current,
    close: () => {
      meter.closed = true;
    }
  };
  return meter;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('hands-free capture wiring (US-1503)', () => {
  it('ends the turn on sustained silence without anyone pressing stop', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const meter = fakeMeter();
    const host: LevelHost = { meter: () => meter };
    const stream = fakeStream();
    const recorder = new FakeRecorder();
    const ended = vi.fn();
    const capture = new MicrophoneCapture(fakeHost(recorder, stream), undefined, {
      host,
      onSilence: ended,
      now: () => clock
    });

    await capture.start();
    // Speak, then stop.
    for (const level of speechThenSilence(HANDS_FREE.silenceHoldMs + 500)) {
      meter.current = level;
      clock += HANDS_FREE.sampleMs;
      vi.advanceTimersByTime(HANDS_FREE.sampleMs);
    }

    expect(ended).toHaveBeenCalledTimes(1);

    capture.cancel();
  });

  it('stops sampling and closes the meter as soon as the turn ends', async () => {
    vi.useFakeTimers();
    const meter = fakeMeter();
    const stream = fakeStream();
    const recorder = new FakeRecorder();
    const ended = vi.fn();
    const capture = new MicrophoneCapture(fakeHost(recorder, stream), undefined, {
      host: { meter: () => meter },
      onSilence: ended,
      now: () => Date.now()
    });

    await capture.start();
    capture.cancel();
    meter.current = 1;
    vi.advanceTimersByTime(HANDS_FREE.sampleMs * 50);

    expect(meter.closed).toBe(true);
    expect(ended).not.toHaveBeenCalled();
    expect(stream.stopped).toBe(1);
    expect(capture.recording).toBe(false);
  });

  it('still records when the platform has no meter, so push-to-talk survives', async () => {
    const stream = fakeStream();
    const recorder = new FakeRecorder();
    const ended = vi.fn();
    const capture = new MicrophoneCapture(fakeHost(recorder, stream), undefined, {
      host: { meter: () => null },
      onSilence: ended
    });

    await capture.start();

    expect(capture.recording).toBe(true);
    expect(recorder.started).toBe(true);
    expect(ended).not.toHaveBeenCalled();

    capture.cancel();
  });

  it('never samples a level when no silence listener was given', async () => {
    vi.useFakeTimers();
    const meter = fakeMeter();
    const looked = vi.spyOn(meter, 'level');
    const capture = new MicrophoneCapture(fakeHost(new FakeRecorder(), fakeStream()));

    await capture.start();
    meter.current = 1;
    vi.advanceTimersByTime(HANDS_FREE.sampleMs * 20);

    expect(looked).not.toHaveBeenCalled();

    capture.cancel();
  });

  it('has no level host on a platform without AudioContext', () => {
    expect(browserLevelHost()).toBeNull();
  });
});
