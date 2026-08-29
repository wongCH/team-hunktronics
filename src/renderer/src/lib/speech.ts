// Reading a reply aloud with the platform's own synthesiser (US-1502).
//
// This uses the Web Speech API already present in Electron's Chromium renderer: no cloud
// service, no bundled model, no new dependency. Only voices the platform reports as
// `localService` are offered, so the reply text is spoken by this machine and is never
// handed to a remote synthesis service.
//
// The host is injected rather than reached for directly, so every behaviour below —
// unsupported platform, interruption, streaming — is testable without a DOM.
import {
  NEURAL_VOICES,
  SPEECH_RATE,
  checkSynthesisSupport,
  clampSpeechRate,
  pendingSpeech
} from '@shared/voice';
import type { AppSettings, ConnectionConfig, SpeechEngineKind, VoiceSpeech } from '@shared/types';
import { api } from '@/lib/api';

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
 * The only thing {@link SpeechSession} and {@link ReplySpeaker} need from a synthesiser.
 *
 * The seam exists so the streaming rules — what is safe to say, when a stop takes effect,
 * when the sound has actually finished — are written once and hold for both the platform
 * voices and a neural voice served from this machine.
 */
export interface SpeechEngine {
  /** False when nothing was spoken, so a caller never reports "speaking" for a no-op. */
  speak(text: string, options?: SpeakOptions, onEnd?: () => void): boolean;
  /** Stops immediately, including anything already queued. Safe to call when idle. */
  cancel(): void;
  /** Why speaking is unavailable, or null when it works. Always actionable. */
  unavailableReason(): string | null;
}

/**
 * A one-at-a-time reader over the platform synthesiser.
 *
 * Nothing is ever spoken that the caller did not hand over, so tool output and system
 * context — which the user never saw — cannot be read aloud: only assistant message text
 * reaches `speak`.
 */
export class SpeechReader implements SpeechEngine {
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
  /** Passages handed to the synthesiser that have not reported back yet. */
  private outstanding = 0;
  private complete = false;
  private idled = false;

  constructor(
    private readonly reader: SpeechEngine,
    private readonly options: SpeakOptions = {},
    /**
     * Called once, when the last passage of a finished reply has actually been spoken.
     * A stop control must disappear when the sound ends, not when the text does.
     */
    private readonly onIdle?: () => void
  ) {}

  /** Feeds the reply so far; returns the passage that was spoken, if any. */
  push(raw: string, final: boolean): string {
    if (this.stopped) return '';
    const next = pendingSpeech(raw, this.cursor, final);
    this.cursor = next.cursor;
    if (final) this.complete = true;
    let spoken = '';
    if (next.text) {
      this.outstanding += 1;
      if (this.reader.speak(next.text, this.options, () => this.settle())) spoken = next.text;
      else this.outstanding -= 1;
    }
    this.notifyIfIdle();
    return spoken;
  }

  /** Cancels the synthesiser and refuses every later chunk of this reply. */
  stop(): void {
    this.stopped = true;
    this.outstanding = 0;
    this.reader.cancel();
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** True while a passage is queued or being spoken. */
  get isSpeaking(): boolean {
    return !this.stopped && this.outstanding > 0;
  }

  private settle(): void {
    if (this.outstanding > 0) this.outstanding -= 1;
    this.notifyIfIdle();
  }

  private notifyIfIdle(): void {
    if (this.idled || this.stopped || !this.complete || this.outstanding > 0) return;
    this.idled = true;
    this.onIdle?.();
  }
}

export interface SpeakReplyInput {
  /** Identifies what is being spoken; a different key supersedes whatever came before. */
  key: string;
  /** The global opt-in. Speech never starts when this is false. */
  enabled: boolean;
  options?: SpeakOptions;
  /** Called when the reply has finished being spoken on its own. */
  onIdle?: () => void;
}

/**
 * The one thing in the renderer allowed to make noise (US-1502).
 *
 * It holds at most one {@link SpeechSession}, so starting a new reply, replaying an old one,
 * or navigating away all silence whatever was speaking rather than layering voices. Consent
 * is re-checked on every call instead of captured when a reply started, so turning the
 * setting off mid-reply stops it.
 */
export class ReplySpeaker {
  private session: SpeechSession | null = null;
  private activeKey: string | null = null;

  constructor(private readonly reader: SpeechEngine) {}

  /** What is being spoken right now, or null when the app is silent. */
  get key(): string | null {
    return this.activeKey;
  }

  /** Why nothing can be read aloud on this machine, or null when it can. */
  unavailableReason(): string | null {
    return this.reader.unavailableReason();
  }

  /**
   * Speaks whatever has become safe to say in a reply that is still arriving. Returns true
   * when a passage was actually handed to the synthesiser.
   */
  push(input: SpeakReplyInput & { raw: string; final: boolean }): boolean {
    if (!input.enabled) {
      this.stop();
      return false;
    }
    if (this.activeKey !== input.key || !this.session) {
      this.begin(input);
    }
    return this.session!.push(input.raw, input.final) !== '';
  }

  /**
   * Reads one finished message from its beginning. The global opt-in still applies: the
   * replay control is only offered when replies may be spoken at all.
   */
  replay(input: SpeakReplyInput & { text: string }): boolean {
    if (!input.enabled) {
      this.stop();
      return false;
    }
    this.begin(input);
    return this.session!.push(input.text, true) !== '';
  }

  /** Silences the app immediately. Safe to call when nothing is speaking. */
  stop(): void {
    this.session?.stop();
    this.session = null;
    this.activeKey = null;
  }

  private begin(input: SpeakReplyInput): void {
    this.stop();
    this.activeKey = input.key;
    this.session = new SpeechSession(this.reader, input.options ?? {}, () => {
      if (this.activeKey === input.key) {
        this.session = null;
        this.activeKey = null;
      }
      input.onIdle?.();
    });
  }
}

let sharedSpeaker: ReplySpeaker | null = null;
let sharedEngineKind: SpeechEngineKind = 'system';

/**
 * Chooses which synthesiser makes the sound from here on.
 *
 * Switching silences whatever is speaking rather than layering the old engine under the
 * new one — a half-spoken reply in the previous voice would otherwise keep going.
 */
export function selectSpeechEngine(kind: SpeechEngineKind): void {
  if (kind === sharedEngineKind && sharedSpeaker) return;
  sharedSpeaker?.stop();
  sharedSpeaker = null;
  sharedEngineKind = kind;
}

/**
 * The renderer-wide {@link ReplySpeaker}. Cached for the same reason the reader is: two
 * speakers would each believe they owned the synthesiser and neither stop would be total.
 */
export function getReplySpeaker(): ReplySpeaker {
  if (!sharedSpeaker) {
    sharedSpeaker = new ReplySpeaker(
      sharedEngineKind === 'neural' ? getNeuralSpeechEngine() : getSpeechReader()
    );
  }
  return sharedSpeaker;
}

// ---------------------------------------------------------------------------
// Neural synthesis (US-1502)
// ---------------------------------------------------------------------------

/** Plays one synthesised passage. Injected so the queue is testable without an <audio>. */
export interface AudioPlaybackHost {
  play(mediaType: string, data: string, onEnd: () => void): void;
  stop(): void;
}

/**
 * The renderer's real player, or null where there is no DOM.
 *
 * A blob URL rather than a data URL so a passage is not carried around as a megabyte-long
 * string, and it is revoked as soon as playback ends or is stopped.
 */
export function browserAudioHost(): AudioPlaybackHost | null {
  const scope = globalThis as {
    Audio?: new () => HTMLAudioElement;
    URL?: { createObjectURL(blob: Blob): string; revokeObjectURL(url: string): void };
  };
  if (typeof scope.Audio !== 'function' || typeof scope.URL?.createObjectURL !== 'function') {
    return null;
  }
  let current: HTMLAudioElement | null = null;
  let currentUrl: string | null = null;
  const release = (): void => {
    if (currentUrl) scope.URL?.revokeObjectURL(currentUrl);
    currentUrl = null;
    current = null;
  };
  return {
    play(mediaType, data, onEnd) {
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      const url = scope.URL!.createObjectURL(new Blob([bytes], { type: mediaType }));
      const audio = new scope.Audio!();
      current = audio;
      currentUrl = url;
      const finish = (): void => {
        if (current === audio) release();
        onEnd();
      };
      audio.onended = finish;
      audio.onerror = finish;
      audio.src = url;
      void audio.play().catch(finish);
    },
    stop() {
      current?.pause();
      release();
    }
  };
}

export const NO_NEURAL_PLAYBACK_MESSAGE =
  'This platform cannot play audio, so a neural voice cannot be used. Choose the platform voice in Settings → Voice.';

/**
 * Speaks through a synthesis server on this machine (US-1502).
 *
 * Passages are queued and played one at a time for the same reason the platform reader is
 * one-at-a-time: {@link SpeechSession} counts outstanding passages to know when a reply has
 * finished being heard, and overlapping audio would make that count meaningless. A request
 * that fails still settles its passage, so a dead endpoint leaves the UI idle rather than
 * stuck on "speaking".
 */
export class NeuralSpeechEngine implements SpeechEngine {
  private queue: { text: string; voice: string | null; onEnd?: () => void }[] = [];
  private playing = false;
  /** Bumped on every cancel, so audio already in flight is discarded when it lands. */
  private generation = 0;
  private lastFailure: string | null = null;

  constructor(
    private readonly host: AudioPlaybackHost | null,
    private readonly synthesize: (request: {
      text: string;
      voice: string | null;
    }) => Promise<VoiceSpeech>
  ) {}

  unavailableReason(): string | null {
    if (!this.host) return NO_NEURAL_PLAYBACK_MESSAGE;
    return this.lastFailure;
  }

  speak(text: string, options: SpeakOptions = {}, onEnd?: () => void): boolean {
    const passage = text.trim();
    if (!this.host || !passage) return false;
    this.queue.push({ text: passage, voice: options.voiceUri ?? null, onEnd });
    void this.drain();
    return true;
  }

  cancel(): void {
    this.generation += 1;
    this.queue = [];
    this.playing = false;
    this.host?.stop();
  }

  private async drain(): Promise<void> {
    if (this.playing) return;
    this.playing = true;
    const generation = this.generation;
    while (this.queue.length && generation === this.generation) {
      const next = this.queue.shift();
      if (!next) break;
      await this.playOne(next, generation);
    }
    if (generation === this.generation) this.playing = false;
  }

  private async playOne(
    passage: { text: string; voice: string | null; onEnd?: () => void },
    generation: number
  ): Promise<void> {
    let result: VoiceSpeech;
    try {
      result = await this.synthesize({ text: passage.text, voice: passage.voice });
    } catch (error) {
      result = { ok: false, mediaType: '', data: '', message: String((error as Error).message) };
    }
    if (generation !== this.generation) return;
    if (!result.ok || !result.data) {
      this.lastFailure = result.message || 'The reply could not be spoken.';
      passage.onEnd?.();
      return;
    }
    this.lastFailure = null;
    await new Promise<void>((resolve) => {
      this.host?.play(result.mediaType, result.data, () => {
        passage.onEnd?.();
        resolve();
      });
    });
  }
}

let sharedNeuralEngine: NeuralSpeechEngine | null = null;

/** The renderer-wide neural engine, cached so one cancel silences everything queued. */
export function getNeuralSpeechEngine(): NeuralSpeechEngine {
  if (!sharedNeuralEngine) {
    sharedNeuralEngine = new NeuralSpeechEngine(browserAudioHost(), (request) =>
      api.voice.speak(request)
    );
  }
  return sharedNeuralEngine;
}

/**
 * The voices offered by whichever engine is configured, and why none can be used.
 *
 * One function so the Settings picker and the per-agent picker can never disagree about
 * what is on offer — an agent assigned a voice its engine does not have would simply go
 * unheard.
 */
export function voiceChoices(
  settings: AppSettings | null | undefined,
  connections: readonly ConnectionConfig[]
): { voices: SpeechVoiceLike[]; unavailable: string | null } {
  if (settings?.speechEngine !== 'neural') {
    const reader = getSpeechReader();
    return { voices: reader.voices(), unavailable: reader.unavailableReason() };
  }
  const connection = connections.find((item) => item.id === settings.speechConnectionId) ?? null;
  const support = checkSynthesisSupport({
    engine: 'neural',
    providerType: connection?.providerType ?? null,
    connectionName: connection?.label ?? null,
    baseUrl: connection?.baseUrl ?? null,
    model: settings.speechModel
  });
  return {
    voices: NEURAL_VOICES.map((voice) => ({
      voiceURI: voice.id,
      name: voice.name,
      lang: voice.lang,
      localService: true
    })),
    unavailable: support.ok ? getNeuralSpeechEngine().unavailableReason() : support.message
  };
}
