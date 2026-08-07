// Capturing one dictation turn with the platform's own recorder (US-1501).
//
// This uses `getUserMedia` plus `MediaRecorder`, both already present in Electron's
// Chromium renderer: no cloud SDK, no bundled model, no new dependency.
//
// Audio is transient. The buffer is bounded while chunks arrive, the recording stops
// itself at a hard time limit, every track is stopped when capture ends (so the OS
// recording indicator goes out), and the chunks are dropped the moment they have been
// encoded — or immediately, without being encoded at all, if the turn is cancelled.
import { VOICE_LIMITS, normalizeAudioType, type VoiceAudioType } from '@shared/voice';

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
    createRecorder: (stream, mediaType) => new Recorder(stream, { mimeType: mediaType })
  };
}

export interface CapturedAudio {
  mediaType: VoiceAudioType;
  /** Base64 payload for exactly one turn. Never written to disk by this module. */
  data: string;
  byteLength: number;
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

  constructor(
    private readonly host: RecorderHost | null,
    /** Called when the hard time or size limit ends the turn on its own. */
    private readonly onAutoStop?: (reason: string) => void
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
