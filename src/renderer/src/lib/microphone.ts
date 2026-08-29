// Capturing one dictation turn with the platform's own recorder (US-1501).
//
// This uses `getUserMedia` plus `MediaRecorder`, both already present in Electron's
// Chromium renderer: no cloud SDK, no bundled model, no new dependency.
//
// Audio is transient. The buffer is bounded while chunks arrive, the recording stops
// itself at a hard time limit, every track is stopped when capture ends (so the OS
// recording indicator goes out), and the chunks are dropped the moment they have been
// encoded — or immediately, without being encoded at all, if the turn is cancelled.
import { HANDS_FREE, VOICE_LIMITS, normalizeAudioType, type VoiceAudioType } from '@shared/voice';

export interface MediaTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaTrackLike[];
}

export interface BlobLike {
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface MediaRecorderLike {
  mimeType: string;
  start(timesliceMs?: number): void;
  stop(): void;
  ondataavailable: ((event: { data: BlobLike }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface RecorderHost {
  /** Requests microphone access. Rejects with the platform's own DOMException. */
  getUserMedia(): Promise<MediaStreamLike>;
  /** Chooses a container this platform can record, or null when none is supported. */
  preferredType(): VoiceAudioType | null;
  createRecorder(stream: MediaStreamLike, mediaType: VoiceAudioType): MediaRecorderLike;
  /**
   * Re-encodes a finished turn as 16 kHz mono WAV, or returns null when the platform
   * cannot decode it.
   *
   * `MediaRecorder` only produces compressed containers, and the local transcription
   * servers people actually run — whisper.cpp above all — reject Opus outright. Converting
   * here, where a decoder already exists, is what makes dictation work against them; the
   * caller keeps the original container when this returns null, so an endpoint that does
   * accept Opus is unaffected.
   */
  toWav?(bytes: Uint8Array, mediaType: VoiceAudioType): Promise<Uint8Array | null>;
}

export const NO_MICROPHONE_API_MESSAGE =
  'This platform cannot record audio, so speaking to an agent is unavailable here. Type your message instead.';
export const PERMISSION_DENIED_MESSAGE =
  'Microphone access was refused. Allow the microphone for this app in your system privacy settings, then try again — nothing was recorded.';
export const NO_MICROPHONE_MESSAGE =
  'No microphone was found. Connect one and try again, or type your message instead.';
export const MIC_BUSY_MESSAGE =
  'The microphone is in use by another application. Close it and try again.';
export const RECORDING_TOO_LONG_MESSAGE = `Recording stopped at ${Math.round(
  VOICE_LIMITS.maxRecordingMs / 1000
)} seconds. Send this turn, then continue.`;

/** Turns a capture failure into an actionable sentence. Never surfaces a raw DOM error. */
export function microphoneErrorMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return PERMISSION_DENIED_MESSAGE;
    case 'NotFoundError':
    case 'OverconstrainedError':
      return NO_MICROPHONE_MESSAGE;
    case 'NotReadableError':
    case 'AbortError':
      return MIC_BUSY_MESSAGE;
    default:
      return 'The microphone could not be started. Type your message instead.';
  }
}

/** Base64 without Node's Buffer, chunked so a long recording cannot blow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** Sample rate every Whisper build works in. Converting here keeps the payload small too. */
export const WAV_SAMPLE_RATE = 16_000;

/**
 * 16-bit PCM mono WAV around already-decoded samples.
 *
 * Pure, so the header every transcription server parses is pinned by a test rather than
 * trusted to a browser API that is not available in one.
 */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(44 + index * 2, Math.round(clamped * 0x7fff), true);
  }
  return bytes;
}

/**
 * The renderer's real recorder, or `null` when the platform has none — returning `null`
 * rather than throwing is what lets push-to-talk degrade to plain typing.
 */
export function browserRecorderHost(): RecorderHost | null {
  // Cast through `unknown`: the DOM lib's `MediaRecorder` is structurally narrower than the
  // minimal shape used here, and the point of that shape is to stay mockable in tests.
  const scope = globalThis as unknown as {
    navigator?: { mediaDevices?: { getUserMedia?: (c: unknown) => Promise<MediaStreamLike> } };
    MediaRecorder?: {
      new (stream: MediaStreamLike, options: { mimeType: string }): MediaRecorderLike;
      isTypeSupported?: (type: string) => boolean;
    };
    AudioContext?: new () => {
      decodeAudioData(buffer: ArrayBuffer): Promise<{
        duration: number;
        numberOfChannels: number;
        sampleRate: number;
      }>;
      close(): Promise<void>;
    };
    OfflineAudioContext?: new (
      channels: number,
      length: number,
      sampleRate: number
    ) => {
      destination: unknown;
      createBufferSource(): {
        buffer: unknown;
        connect(destination: unknown): void;
        start(): void;
      };
      startRendering(): Promise<{ getChannelData(channel: number): Float32Array }>;
    };
  };
  const getUserMedia = scope.navigator?.mediaDevices?.getUserMedia;
  const Recorder = scope.MediaRecorder;
  if (!getUserMedia || typeof Recorder !== 'function') return null;
  return {
    // Echo cancellation and noise suppression are on because dictation is usually taken
    // on a laptop microphone while the agent may also be speaking.
    getUserMedia: () =>
      getUserMedia.call(scope.navigator!.mediaDevices, {
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false
      }),
    preferredType: () => {
      const supported = Recorder.isTypeSupported;
      for (const candidate of ['audio/webm', 'audio/ogg', 'audio/mp4'] as const) {
        if (!supported || supported(candidate)) return candidate;
      }
      return null;
    },
    createRecorder: (stream, mediaType) => new Recorder(stream, { mimeType: mediaType }),
    toWav: async (bytes) => {
      const Ctx = scope.AudioContext;
      const Offline = scope.OfflineAudioContext;
      if (typeof Ctx !== 'function' || typeof Offline !== 'function') return null;
      const decoder = new Ctx();
      try {
        // `slice` copies out of the pooled buffer: `decodeAudioData` detaches what it is given.
        const decoded = await decoder.decodeAudioData(
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
        );
        const frames = Math.ceil(decoded.duration * WAV_SAMPLE_RATE);
        if (!frames) return null;
        // Rendering offline is what downmixes to mono and resamples to 16 kHz, using the
        // platform's own resampler rather than a hand-rolled one.
        const offline = new Offline(1, frames, WAV_SAMPLE_RATE);
        const source = offline.createBufferSource();
        source.buffer = decoded;
        source.connect(offline.destination);
        source.start();
        const rendered = await offline.startRendering();
        return encodeWav(rendered.getChannelData(0), WAV_SAMPLE_RATE);
      } catch {
        // An undecodable container is not a failure: the caller sends the original instead.
        return null;
      } finally {
        void decoder.close().catch(() => undefined);
      }
    }
  };
}

export interface CapturedAudio {
  mediaType: VoiceAudioType;
  /** Base64 payload for exactly one turn. Never written to disk by this module. */
  data: string;
  byteLength: number;
}

/** Reads how loud the microphone is right now, without keeping any audio (US-1503). */
export interface AudioLevelMeter {
  /** Root-mean-square amplitude of the latest frame, 0..1. */
  level(): number;
  close(): void;
}

export interface LevelHost {
  /** Returns a meter for this stream, or null when the platform cannot measure one. */
  meter(stream: MediaStreamLike): AudioLevelMeter | null;
}

/**
 * The renderer's real level meter, or `null` when the platform has no `AudioContext`.
 *
 * Only an amplitude is ever read: `getByteTimeDomainData` fills a scratch frame that is
 * reused and never copied, so hands-free listening adds no second buffer of audio and
 * nothing here can be replayed, stored or sent.
 */
export function browserLevelHost(): LevelHost | null {
  type AudioGraph = {
    createMediaStreamSource(stream: unknown): { connect(node: unknown): void; disconnect(): void };
    createAnalyser(): { fftSize: number; getByteTimeDomainData(target: Uint8Array): void };
    close(): unknown;
  };
  const scope = globalThis as unknown as { AudioContext?: new () => AudioGraph };
  const Context = scope.AudioContext;
  if (typeof Context !== 'function') return null;
  return {
    meter(stream) {
      let context: AudioGraph;
      try {
        context = new Context();
      } catch {
        return null;
      }
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      const source = context.createMediaStreamSource(stream);
      source.connect(analyser);
      const frame = new Uint8Array(analyser.fftSize);
      let closed = false;
      return {
        level: () => {
          if (closed) return 0;
          analyser.getByteTimeDomainData(frame);
          let sum = 0;
          for (const sample of frame) {
            const centred = (sample - 128) / 128;
            sum += centred * centred;
          }
          return Math.sqrt(sum / frame.length);
        },
        close: () => {
          if (closed) return;
          closed = true;
          try {
            source.disconnect();
            context.close();
          } catch {
            // The graph is already gone; releasing it twice is not an error worth raising.
          }
        }
      };
    }
  };
}

/**
 * Decides when a spoken turn has ended (US-1503).
 *
 * Deliberately a pure state machine fed one level and one timestamp at a time: silence
 * detection that lives inside an audio callback cannot be tested, and this one has to be,
 * because getting it wrong either cuts a user off mid-sentence or never ends the turn.
 *
 * A turn ends only after speech was actually heard, so an open microphone in a quiet room
 * keeps waiting instead of sending an empty turn — the recorder's own hard time limit is
 * what ends that case.
 */
export class SilenceWatcher {
  private startedAt: number | null = null;
  private last = 0;
  private speechMs = 0;
  private silentMs = 0;
  private ended = false;

  constructor(
    private readonly limits: {
      silenceLevel: number;
      silenceHoldMs: number;
      minSpeechMs: number;
      leadInMs: number;
    } = HANDS_FREE
  ) {}

  /** True once enough speech has been heard for silence to be able to end the turn. */
  get heardSpeech(): boolean {
    return this.speechMs >= this.limits.minSpeechMs;
  }

  /** Feeds one sample. Returns true exactly once: on the sample that ends the turn. */
  observe(level: number, atMs: number): boolean {
    if (this.ended) return false;
    if (this.startedAt === null) {
      this.startedAt = atMs;
      this.last = atMs;
      return false;
    }
    const elapsed = Math.max(0, atMs - this.last);
    this.last = atMs;

    if (level > this.limits.silenceLevel) {
      this.speechMs += elapsed;
      this.silentMs = 0;
      return false;
    }
    // The first moments after the microphone opens are ignored: the stream has not settled
    // and the user has not started yet.
    if (atMs - this.startedAt < this.limits.leadInMs) return false;
    if (!this.heardSpeech) return false;

    this.silentMs += elapsed;
    if (this.silentMs < this.limits.silenceHoldMs) return false;
    this.ended = true;
    return true;
  }
}

/** Ends a turn on sustained silence. Absent means push-to-talk: the user ends the turn. */
export interface SilenceListener {
  host: LevelHost | null;
  onSilence: () => void;
  /** Injected by tests so the state machine can be driven without real time. */
  now?: () => number;
}

/**
 * One push-to-talk capture.
 *
 * A capture is never started implicitly: the caller must call {@link start}, which is what
 * triggers the platform's own permission prompt. While it runs the stream is held, and
 * {@link stop} or {@link cancel} always releases every track so the OS indicator clears.
 */
export class MicrophoneCapture {
  private stream: MediaStreamLike | null = null;
  private recorder: MediaRecorderLike | null = null;
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private mediaType: VoiceAudioType | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private overflowed = false;
  /**
   * Resolves once the platform recorder has actually stopped. Wired at start rather than
   * at stop, because the hard time and size limits end a turn on their own — without this
   * the caller's later `stop()` would ask an already-inactive recorder to stop again.
   */
  private stopped: Promise<void> | null = null;
  private stopRequested = false;
  private meter: AudioLevelMeter | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly host: RecorderHost | null,
    /** Called when the hard time or size limit ends the turn on its own. */
    private readonly onAutoStop?: (reason: string) => void,
    /** Ends the turn on sustained silence (US-1503). Omitted leaves push-to-talk alone. */
    private readonly silence?: SilenceListener
  ) {}

  get supported(): boolean {
    return this.host !== null && this.host.preferredType() !== null;
  }

  get recording(): boolean {
    return this.recorder !== null;
  }

  /**
   * Opens the microphone. Throws a message that is already safe to show; the caller shows
   * it and stays in typing mode.
   */
  async start(): Promise<void> {
    if (!this.host) throw new Error(NO_MICROPHONE_API_MESSAGE);
    const mediaType = this.host.preferredType();
    if (!mediaType) throw new Error(NO_MICROPHONE_API_MESSAGE);
    if (this.recorder) return;

    let stream: MediaStreamLike;
    try {
      stream = await this.host.getUserMedia();
    } catch (error) {
      throw new Error(microphoneErrorMessage(error));
    }
    let recorder: MediaRecorderLike;
    try {
      recorder = this.host.createRecorder(stream, mediaType);
    } catch (error) {
      this.release(stream);
      throw new Error(microphoneErrorMessage(error));
    }

    this.stream = stream;
    this.recorder = recorder;
    this.mediaType = normalizeAudioType(recorder.mimeType) ?? mediaType;
    this.chunks = [];
    this.bytes = 0;
    this.overflowed = false;
    this.stopRequested = false;

    recorder.ondataavailable = (event) => {
      void this.absorb(event.data);
    };
    this.stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      recorder.onerror = () => resolve();
    });
    recorder.start(250);
    this.timer = setTimeout(() => {
      this.onAutoStop?.(RECORDING_TOO_LONG_MESSAGE);
      this.requestStop();
    }, VOICE_LIMITS.maxRecordingMs);
    this.watchForSilence(stream);
  }

  /**
   * Starts sampling the level so the turn can end itself (US-1503).
   *
   * A platform with no meter simply keeps push-to-talk: the caller still has a control, and
   * the hard time limit still ends the turn, so a missing `AudioContext` degrades rather
   * than leaving the microphone open with nothing able to close it.
   */
  private watchForSilence(stream: MediaStreamLike): void {
    const silence = this.silence;
    const meter = silence?.host?.meter(stream) ?? null;
    if (!silence || !meter) return;
    const now = silence.now ?? (() => Date.now());
    const watcher = new SilenceWatcher();
    this.meter = meter;
    this.poll = setInterval(() => {
      // Teardown can win the race with an in-flight tick; a stopped recorder is not a turn.
      if (!this.recorder) return;
      if (watcher.observe(meter.level(), now())) silence.onSilence();
    }, HANDS_FREE.sampleMs);
  }

  /** Asks the platform recorder to stop exactly once, whoever asked first. */
  private requestStop(): void {
    if (this.stopRequested) return;
    this.stopRequested = true;
    this.recorder?.stop();
  }

  private async absorb(blob: BlobLike): Promise<void> {
    if (!this.recorder || this.overflowed) return;
    if (this.bytes + blob.size > VOICE_LIMITS.maxAudioBytes) {
      // Refuse to grow past the ceiling rather than buffering and truncating later.
      this.overflowed = true;
      this.onAutoStop?.(RECORDING_TOO_LONG_MESSAGE);
      this.requestStop();
      return;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    this.chunks.push(bytes);
    this.bytes += bytes.byteLength;
  }

  /**
   * Ends the turn and returns the encoded audio, or `null` when nothing usable was
   * captured. The buffer is dropped before returning either way.
   */
  async stop(): Promise<CapturedAudio | null> {
    if (!this.recorder) return null;
    const stopped = this.stopped ?? Promise.resolve();
    this.requestStop();
    await stopped;
    const mediaType = this.mediaType;
    const chunks = this.chunks;
    const bytes = this.bytes;
    this.teardown();
    if (!mediaType || !bytes) return null;
    const merged = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks.length = 0;
    const wav = await this.host?.toWav?.(merged, mediaType).catch(() => null);
    // Only swap in the WAV if it still fits: the ceiling is a hard limit on what is sent,
    // not on what was recorded.
    if (wav?.byteLength && wav.byteLength <= VOICE_LIMITS.maxAudioBytes) {
      return { mediaType: 'audio/wav', data: toBase64(wav), byteLength: wav.byteLength };
    }
    return { mediaType, data: toBase64(merged), byteLength: bytes };
  }

  /** Abandons the turn: the microphone is released and the buffer is discarded unencoded. */
  cancel(): void {
    this.requestStop();
    this.teardown();
  }

  private teardown(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.meter?.close();
    this.meter = null;
    this.stopped = null;
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      this.recorder.onerror = null;
    }
    this.recorder = null;
    this.release(this.stream);
    this.stream = null;
    this.chunks = [];
    this.bytes = 0;
    this.mediaType = null;
  }

  private release(stream: MediaStreamLike | null): void {
    for (const track of stream?.getTracks() ?? []) track.stop();
  }
}
