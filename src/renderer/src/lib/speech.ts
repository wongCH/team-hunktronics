// Reading a reply aloud with the platform's own synthesiser (US-1502).
//
// This uses the Web Speech API already present in Electron's Chromium renderer: no cloud
// service, no bundled model, no new dependency. Only voices the platform reports as
// `localService` are offered, so the reply text is spoken by this machine and is never
// handed to a remote synthesis service.
//
// The host is injected rather than reached for directly, so every behaviour below —
// unsupported platform, interruption, streaming — is testable without a DOM.
import { SPEECH_RATE, clampSpeechRate, pendingSpeech } from '@shared/voice';

export interface SpeechVoiceLike {
  voiceURI: string;
  name: string;
  lang: string;
  /** True when the platform synthesises on this machine rather than over the network. */
  localService: boolean;
}

export interface SpeechUtteranceLike {
  text: string;
  voice: SpeechVoiceLike | null;
  rate: number;
  lang: string;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

export interface SpeechSynthesisLike {
  speak(utterance: SpeechUtteranceLike): void;
  cancel(): void;
  getVoices(): SpeechVoiceLike[];
}

export interface SpeechHost {
  synth: SpeechSynthesisLike;
  createUtterance: (text: string) => SpeechUtteranceLike;
}

export const NO_SYNTHESIS_MESSAGE =
  'This platform has no speech synthesis, so replies cannot be read aloud. Everything is still shown in the transcript.';
export const NO_LOCAL_VOICE_MESSAGE =
  'No on-device voice is installed, so nothing is read aloud. Replies are never sent to a remote synthesis service. Install a system voice to enable this.';

/**
 * The renderer's real synthesiser, or `null` when the platform has none. Returning `null`
 * rather than throwing is what lets the feature degrade to plain typing and reading.
 */
export function browserSpeechHost(): SpeechHost | null {
  const scope = globalThis as {
    speechSynthesis?: SpeechSynthesisLike;
    SpeechSynthesisUtterance?: new (text: string) => SpeechUtteranceLike;
  };
  const synth = scope.speechSynthesis;
  const Utterance = scope.SpeechSynthesisUtterance;
  if (!synth || typeof synth.speak !== 'function' || typeof Utterance !== 'function') return null;
  return { synth, createUtterance: (text) => new Utterance(text) };
}

export interface SpeakOptions {
  voiceUri?: string | null;
  rate?: number;
  lang?: string | null;
}

/**
 * A one-at-a-time reader over the platform synthesiser.
 *
 * Nothing is ever spoken that the caller did not hand over, so tool output and system
 * context — which the user never saw — cannot be read aloud: only assistant message text
 * reaches `speak`.
 */
export class SpeechReader {
  constructor(private readonly host: SpeechHost | null) {}

  get supported(): boolean {
    return this.host !== null;
  }

  /** Only voices the platform synthesises locally. A remote voice is never offered. */
  voices(): SpeechVoiceLike[] {
    if (!this.host) return [];
    try {
      return this.host.synth.getVoices().filter((voice) => voice.localService === true);
    } catch {
      return [];
    }
  }

  /** Why speaking is unavailable, or `null` when it works. Always actionable. */
  unavailableReason(): string | null {
    if (!this.host) return NO_SYNTHESIS_MESSAGE;
    if (!this.voices().length) return NO_LOCAL_VOICE_MESSAGE;
    return null;
  }

  /**
   * Speaks one passage. Returns false when nothing was spoken, so a caller never reports
   * "speaking" for a platform that cannot.
   */
  speak(text: string, options: SpeakOptions = {}, onEnd?: () => void): boolean {
    const passage = text.trim();
    if (!this.host || !passage || this.unavailableReason()) return false;
    const utterance = this.host.createUtterance(passage);
    const voice = options.voiceUri
      ? (this.voices().find((candidate) => candidate.voiceURI === options.voiceUri) ?? null)
      : null;
    utterance.voice = voice;
    utterance.rate = clampSpeechRate(options.rate ?? SPEECH_RATE.default);
    if (options.lang) utterance.lang = options.lang;
    else if (voice) utterance.lang = voice.lang;
    if (onEnd) {
      utterance.onend = onEnd;
      utterance.onerror = onEnd;
    }
    this.host.synth.speak(utterance);
    return true;
  }

  /** Stops immediately, including anything already queued. Safe to call when idle. */
  cancel(): void {
    this.host?.synth.cancel();
  }
}

let sharedReader: SpeechReader | null = null;

/**
 * The renderer-wide {@link SpeechReader}.
 *
 * Cached so every caller cancels the same queue — two readers would each hold their own
 * view of what is speaking and a stop from one would not silence the other.
 */
export function getSpeechReader(): SpeechReader {
  if (!sharedReader) sharedReader = new SpeechReader(browserSpeechHost());
  return sharedReader;
}

/**
 * Speaks a reply while it is still streaming (US-1502).
 *
 * The session holds one number — how much of the raw reply has been spoken — and the
 * decision of what is safe to speak next is the pure `pendingSpeech` rule, so a half-open
 * code fence is never read out and a cancel takes effect on the very next chunk.
 */
export class SpeechSession {
  private cursor = 0;
  private stopped = false;

  constructor(
    private readonly reader: SpeechReader,
    private readonly options: SpeakOptions = {}
  ) {}

  /** Feeds the reply so far; returns the passage that was spoken, if any. */
  push(raw: string, final: boolean): string {
    if (this.stopped) return '';
    const next = pendingSpeech(raw, this.cursor, final);
    this.cursor = next.cursor;
    if (!next.text) return '';
    return this.reader.speak(next.text, this.options) ? next.text : '';
  }

  /** Cancels the synthesiser and refuses every later chunk of this reply. */
  stop(): void {
    this.stopped = true;
    this.reader.cancel();
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}
