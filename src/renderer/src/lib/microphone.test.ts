import { afterEach, describe, expect, it, vi } from 'vitest';
import { HANDS_FREE, VOICE_LIMITS } from '@shared/voice';
import {
  MIC_BUSY_MESSAGE,
  MicrophoneCapture,
  NO_MICROPHONE_API_MESSAGE,
  NO_MICROPHONE_MESSAGE,
  PERMISSION_DENIED_MESSAGE,
  RECORDING_TOO_LONG_MESSAGE,
  SilenceWatcher,
  WAV_SAMPLE_RATE,
  browserLevelHost,
  browserRecorderHost,
  encodeWav,
  microphoneErrorMessage,
  toBase64,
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

/**
 * Backlog coverage: US-1501 — the container actually sent for transcription.
 *
 * `MediaRecorder` can only produce compressed containers, and whisper.cpp answers 400 to
 * Opus. Caught in live QA, not by any earlier test: every unit test passed while dictation
 * failed on every real turn.
 */
describe('WAV conversion before sending (US-1501)', () => {
  const silence = (frames: number): Uint8Array =>
    encodeWav(new Float32Array(frames), WAV_SAMPLE_RATE);

  it('writes a header a transcription server can parse', () => {
    const wav = encodeWav(Float32Array.from([0, 1, -1, 0.5]), WAV_SAMPLE_RATE);
    const text = (at: number): string => String.fromCharCode(...wav.subarray(at, at + 4));
    const view = new DataView(wav.buffer);
    expect(text(0)).toBe('RIFF');
    expect(text(8)).toBe('WAVE');
    expect(text(12)).toBe('fmt ');
    expect(text(36)).toBe('data');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(WAV_SAMPLE_RATE);
    expect(view.getUint16(34, true)).toBe(16); // bits per sample
    expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
    expect(view.getUint32(40, true)).toBe(4 * 2);
    // Full scale must not wrap round to the opposite sign.
    expect(view.getInt16(44 + 2, true)).toBe(0x7fff);
    expect(view.getInt16(44 + 4, true)).toBe(-0x7fff);
  });

  it('clamps samples outside the representable range', () => {
    const wav = encodeWav(Float32Array.from([9, -9]), WAV_SAMPLE_RATE);
    const view = new DataView(wav.buffer);
    expect(view.getInt16(44, true)).toBe(0x7fff);
    expect(view.getInt16(46, true)).toBe(-0x7fff);
  });

  it('sends WAV rather than the recorded Opus when the platform can convert', async () => {
    const recorder = new FakeRecorder();
    const converted = silence(160);
    const capture = new MicrophoneCapture({
      ...fakeHost(recorder, fakeStream()),
      toWav: async () => converted
    });
    await capture.start();
    recorder.ondataavailable?.({ data: { size: 4, arrayBuffer: async () => new ArrayBuffer(4) } });
    await Promise.resolve();
    const audio = await capture.stop();
    expect(audio?.mediaType).toBe('audio/wav');
    expect(audio?.byteLength).toBe(converted.byteLength);
  });

  it('keeps the original container when the platform cannot convert', async () => {
    const recorder = new FakeRecorder();
    const capture = new MicrophoneCapture({
      ...fakeHost(recorder, fakeStream()),
      toWav: async () => null
    });
    await capture.start();
    recorder.ondataavailable?.({ data: { size: 4, arrayBuffer: async () => new ArrayBuffer(4) } });
    await Promise.resolve();
    expect((await capture.stop())?.mediaType).toBe('audio/webm');
  });

  it('keeps the original container when conversion throws', async () => {
    const recorder = new FakeRecorder();
    const capture = new MicrophoneCapture({
      ...fakeHost(recorder, fakeStream()),
      toWav: () => Promise.reject(new Error('no decoder'))
    });
    await capture.start();
    recorder.ondataavailable?.({ data: { size: 4, arrayBuffer: async () => new ArrayBuffer(4) } });
    await Promise.resolve();
    expect((await capture.stop())?.mediaType).toBe('audio/webm');
  });

  it('refuses a conversion that would breach the byte ceiling', async () => {
    const recorder = new FakeRecorder();
    const capture = new MicrophoneCapture({
      ...fakeHost(recorder, fakeStream()),
      toWav: async () => new Uint8Array(VOICE_LIMITS.maxAudioBytes + 1)
    });
    await capture.start();
    recorder.ondataavailable?.({ data: { size: 4, arrayBuffer: async () => new ArrayBuffer(4) } });
    await Promise.resolve();
    expect((await capture.stop())?.mediaType).toBe('audio/webm');
  });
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

// ---------------------------------------------------------------------------
// Refusal and fallback (US-1501)
// ---------------------------------------------------------------------------

/**
 * Backlog coverage: US-1501 speaking to an agent — falling back to typing.
 *
 * Every one of these is a way for recording NOT to start, and the promise is the same in
 * all of them: the user is told what happened in a sentence they can act on, the
 * microphone is released, and typing still works. A raw `DOMException` reaching the UI, or
 * a silent failure that leaves a stream open, is the failure being pinned against.
 */

/** A DOMException-shaped rejection, which is what the platform actually throws. */
function domError(name: string): Error {
  const error = new Error(`${name} raised by the platform`);
  error.name = name;
  return error;
}

describe('microphone refusals are actionable (US-1501)', () => {
  it('translates a refused permission into a sentence naming the next step', () => {
    expect(microphoneErrorMessage(domError('NotAllowedError'))).toBe(PERMISSION_DENIED_MESSAGE);
    expect(microphoneErrorMessage(domError('SecurityError'))).toBe(PERMISSION_DENIED_MESSAGE);
    expect(PERMISSION_DENIED_MESSAGE).toMatch(/privacy settings/i);
    // A refusal must also say that nothing was captured, not merely that it failed.
    expect(PERMISSION_DENIED_MESSAGE).toMatch(/nothing was recorded/i);
  });

  it('distinguishes no microphone from a microphone another app is holding', () => {
    expect(microphoneErrorMessage(domError('NotFoundError'))).toBe(NO_MICROPHONE_MESSAGE);
    expect(microphoneErrorMessage(domError('OverconstrainedError'))).toBe(NO_MICROPHONE_MESSAGE);
    expect(microphoneErrorMessage(domError('NotReadableError'))).toBe(MIC_BUSY_MESSAGE);
    expect(microphoneErrorMessage(domError('AbortError'))).toBe(MIC_BUSY_MESSAGE);
  });

  it('never leaks a raw platform error, whatever it is', () => {
    for (const error of [
      domError('WeirdFutureError'),
      new Error('boom'),
      null,
      undefined,
      'nope'
    ]) {
      const message = microphoneErrorMessage(error);

      expect(message).toMatch(/Type your message instead/);
      expect(message).not.toMatch(/raised by the platform|boom/);
    }
  });

  it('every refusal offers typing as the way forward', () => {
    for (const message of [
      NO_MICROPHONE_API_MESSAGE,
      NO_MICROPHONE_MESSAGE,
      PERMISSION_DENIED_MESSAGE,
      MIC_BUSY_MESSAGE
    ]) {
      expect(message).toMatch(/type your message|try again/i);
    }
  });

  it('reports itself unsupported rather than throwing on a platform with no recorder', () => {
    const capture = new MicrophoneCapture(null);

    expect(capture.supported).toBe(false);
    expect(capture.recording).toBe(false);
  });

  it('has no recorder host in an environment without MediaRecorder', () => {
    expect(browserRecorderHost()).toBeNull();
  });

  it('is unsupported when the platform records no container this app accepts', () => {
    const capture = new MicrophoneCapture({
      getUserMedia: async () => fakeStream(),
      preferredType: () => null,
      createRecorder: () => new FakeRecorder()
    });

    expect(capture.supported).toBe(false);
  });

  it('refuses to start with the platform message when there is no recorder at all', async () => {
    await expect(new MicrophoneCapture(null).start()).rejects.toThrow(NO_MICROPHONE_API_MESSAGE);
  });

  it('refuses to start when no supported container exists', async () => {
    const capture = new MicrophoneCapture({
      getUserMedia: async () => fakeStream(),
      preferredType: () => null,
      createRecorder: () => new FakeRecorder()
    });

    await expect(capture.start()).rejects.toThrow(NO_MICROPHONE_API_MESSAGE);
  });

  it('surfaces a denied permission as the actionable sentence, not a DOMException', async () => {
    const capture = new MicrophoneCapture({
      getUserMedia: async () => {
        throw domError('NotAllowedError');
      },
      preferredType: () => 'audio/webm',
      createRecorder: () => new FakeRecorder()
    });

    await expect(capture.start()).rejects.toThrow(PERMISSION_DENIED_MESSAGE);
    // The refusal is recoverable: nothing is left half-open, so a retry can succeed.
    expect(capture.recording).toBe(false);
  });

  it('releases the microphone when the stream opened but the recorder could not be built', async () => {
    const stream = fakeStream();
    const capture = new MicrophoneCapture({
      getUserMedia: async () => stream,
      preferredType: () => 'audio/webm',
      createRecorder: () => {
        throw domError('NotSupportedError');
      }
    });

    await expect(capture.start()).rejects.toThrow(/Type your message instead/);
    // Without this the OS recording indicator would stay lit with nothing recording.
    expect(stream.stopped).toBe(1);
    expect(capture.recording).toBe(false);
  });

  it('recovers after a refusal: a later attempt still opens the microphone', async () => {
    let refuse = true;
    const stream = fakeStream();
    const recorder = new FakeRecorder();
    const capture = new MicrophoneCapture({
      getUserMedia: async () => {
        if (refuse) throw domError('NotAllowedError');
        return stream;
      },
      preferredType: () => 'audio/webm',
      createRecorder: () => recorder
    });

    await expect(capture.start()).rejects.toThrow(PERMISSION_DENIED_MESSAGE);
    refuse = false;
    await capture.start();

    expect(capture.recording).toBe(true);

    capture.cancel();
  });

  it('returns nothing rather than an empty turn when no audio arrived', async () => {
    const capture = new MicrophoneCapture(fakeHost(new FakeRecorder(), fakeStream()));

    // Stopping a capture that was never started is a no-op, not an error.
    await expect(capture.stop()).resolves.toBeNull();

    await capture.start();

    await expect(capture.stop()).resolves.toBeNull();
  });

  it('ends the turn itself at the hard time limit and says why', async () => {
    vi.useFakeTimers();
    const autoStop = vi.fn();
    const recorder = new FakeRecorder();
    const capture = new MicrophoneCapture(fakeHost(recorder, fakeStream()), autoStop);

    await capture.start();
    vi.advanceTimersByTime(VOICE_LIMITS.maxRecordingMs + 10);

    expect(autoStop).toHaveBeenCalledWith(RECORDING_TOO_LONG_MESSAGE);
    expect(RECORDING_TOO_LONG_MESSAGE).toMatch(/Send this turn/);
    expect(recorder.started).toBe(false);

    capture.cancel();
  });

  it('stops at the size ceiling while chunks arrive, instead of buffering then truncating', async () => {
    const autoStop = vi.fn();
    const recorder = new FakeRecorder();
    const stream = fakeStream();
    const capture = new MicrophoneCapture(fakeHost(recorder, stream), autoStop);

    await capture.start();
    // One chunk that alone exceeds the ceiling: refused before it is ever read.
    let read = false;
    recorder.ondataavailable?.({
      data: {
        size: VOICE_LIMITS.maxAudioBytes + 1,
        arrayBuffer: async () => {
          read = true;
          return new ArrayBuffer(0);
        }
      }
    });
    await Promise.resolve();

    expect(autoStop).toHaveBeenCalledWith(RECORDING_TOO_LONG_MESSAGE);
    expect(read).toBe(false);

    capture.cancel();
  });

  it('releases every track when a turn is abandoned, so the recording indicator clears', async () => {
    const stream = fakeStream();
    const capture = new MicrophoneCapture(fakeHost(new FakeRecorder(), stream));

    await capture.start();
    capture.cancel();

    expect(stream.stopped).toBe(1);
    expect(capture.recording).toBe(false);
  });

  it('encodes a captured turn without corrupting it', () => {
    // Base64 is chunked to survive a long recording; the round trip must still be exact.
    const bytes = new Uint8Array(0x8000 * 2 + 7).map((_, index) => index % 256);
    const decoded = Uint8Array.from(atob(toBase64(bytes)), (char) => char.charCodeAt(0));

    expect(decoded).toEqual(bytes);
  });
});
