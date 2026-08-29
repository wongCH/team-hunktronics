// Voice rules for spoken replies (US-1502) and spoken input (US-1501).
//
// This lives in `shared` for the same reason `vision.ts` does: the renderer must EXPLAIN
// why a control is unavailable before the user reaches for it, and the main process must
// REFUSE the same request for the same reason. Duplicating the tables would let the UI
// offer a microphone the run then rejects, or promise "on device" for an endpoint that is
// not on the device.
//
// Nothing here touches an audio byte, a microphone, or the network: it is pure text and
// pure decisions, and every decision is default-deny.
import type { ProviderType, SpeechEngineKind } from './types';
import { PROVIDER_META } from './types';

/** Bounds on one dictation turn. A recording is transient working data, never a record. */
export const VOICE_LIMITS = {
  /** Longest single recording. Capture stops itself here rather than growing forever. */
  maxRecordingMs: 60_000,
  /** Hard ceiling on buffered audio, enforced while chunks arrive, not only at the end. */
  maxAudioBytes: 8 * 1024 * 1024,
  /** Longest transcript accepted back from a transcription endpoint. */
  maxTranscriptChars: 4_000
} as const;

/** Container types a recorder may produce that a transcription endpoint accepts. */
export const VOICE_AUDIO_TYPES = [
  'audio/webm',
  'audio/ogg',
  'audio/wav',
  'audio/mp4',
  'audio/mpeg'
] as const;

export type VoiceAudioType = (typeof VOICE_AUDIO_TYPES)[number];

/**
 * Normalises a `MediaRecorder` mime type (`audio/webm;codecs=opus`) to its container and
 * checks it against the allow-list. Returns `null` for anything unrecognised, so an
 * unexpected container is refused rather than forwarded.
 */
export function normalizeAudioType(mediaType: string | null | undefined): VoiceAudioType | null {
  const container = (mediaType ?? '').split(';')[0].trim().toLowerCase();
  return (VOICE_AUDIO_TYPES as readonly string[]).includes(container)
    ? (container as VoiceAudioType)
    : null;
}

/** File extension used for the upload part; only ever derived from the allow-list above. */
export function audioFileExtension(mediaType: VoiceAudioType): string {
  switch (mediaType) {
    case 'audio/webm':
      return 'webm';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/wav':
      return 'wav';
    case 'audio/mp4':
      return 'm4a';
    case 'audio/mpeg':
      return 'mp3';
  }
}

// ---------------------------------------------------------------------------
// Spoken replies (US-1502)
// ---------------------------------------------------------------------------

export const SPEECH_RATE = { min: 0.5, max: 2, default: 1 } as const;

/** Keeps the rate inside the range every synthesiser accepts; anything odd falls back. */
export function clampSpeechRate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SPEECH_RATE.default;
  return Math.min(SPEECH_RATE.max, Math.max(SPEECH_RATE.min, Math.round(value * 100) / 100));
}

/** Spoken in place of a fenced code block, so a listener knows something was skipped. */
export const CODE_BLOCK_NOTICE = 'Code block skipped.';
/** Spoken in place of a URL, which is unbearable read character by character. */
export const LINK_NOTICE = 'a link';

/**
 * Turns Markdown into something worth hearing (US-1502).
 *
 * Fenced code is announced rather than read out, URLs collapse to a short phrase, and
 * every syntax marker — headings, emphasis, bullets, table pipes, raw HTML — is removed so
 * the synthesiser never spells punctuation at the listener.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  let text = markdown ?? '';
  // Fenced code first: everything inside it is code, not prose. An unterminated fence at
  // the end of a stream is treated as a block too, so a half-written snippet is never read.
  text = text.replace(
    /(^|\n)[ \t]{0,3}```[^\n]*(?:\n[\s\S]*?(?:\n[ \t]{0,3}```[^\n]*|$)|$)/g,
    `$1${CODE_BLOCK_NOTICE}`
  );
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  // Images before links: an image is a link with a leading `!`.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/<https?:\/\/[^>\s]*>/gi, LINK_NOTICE);
  text = text.replace(/\bhttps?:\/\/\S+/gi, LINK_NOTICE);
  // Inline code keeps its words but loses its backticks.
  text = text.replace(/`+([^`]*)`+/g, '$1');
  text = text.replace(/<\/?[A-Za-z][^>]*>/g, ' ');
  // Thematic breaks before list bullets, so `- - -` is not read as a bullet.
  text = text.replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '');
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  text = text.replace(/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  text = text.replace(/^[ \t]*\|.*\|[ \t]*$/gm, (row) => row.replace(/\|/g, ' '));
  text = text.replace(/\*\*\*|\*\*|\*|___|__|_|~~/g, '');
  return text
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * Furthest point in a still-growing reply that is safe to speak.
 *
 * While streaming we stop at the last sentence break, and never past the start of a code
 * fence that has not closed yet — otherwise half a snippet would be read aloud before the
 * fence arrives to suppress it.
 */
export function speechBoundary(raw: string, final: boolean): number {
  const fences = [...raw.matchAll(/(?:^|\n)[ \t]{0,3}```/g)];
  let limit = raw.length;
  if (fences.length % 2 === 1) {
    const open = fences[fences.length - 1];
    limit = open.index ?? 0;
  }
  if (final) return limit;
  const slice = raw.slice(0, limit);
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    if ('.!?…\n'.includes(slice[index])) return index + 1;
  }
  return 0;
}

/**
 * Everything new that can be spoken now, plus the cursor to remember for next time.
 *
 * Pure on purpose: the streaming reader is just this function plus a number, so the
 * "speak while it streams, stop instantly on cancel" behaviour is testable without a
 * synthesiser, a timer, or a DOM.
 */
export function pendingSpeech(
  raw: string,
  cursor: number,
  final: boolean
): { text: string; cursor: number } {
  const boundary = speechBoundary(raw ?? '', final);
  if (boundary <= cursor) return { text: '', cursor };
  const text = stripMarkdownForSpeech(raw.slice(cursor, boundary));
  return { text, cursor: boundary };
}

// ---------------------------------------------------------------------------
// Spoken input (US-1501)
// ---------------------------------------------------------------------------

/**
 * Provider types whose HTTP surface exposes an OpenAI-shaped `/audio/transcriptions`
 * endpoint. `lm-studio` and `openai-compatible` are here because they are how a user
 * points this at a transcription server running on their own machine.
 */
const TRANSCRIBING_PROVIDERS: readonly ProviderType[] = [
  'openai',
  'lm-studio',
  'openai-compatible'
];

export function providerCanTranscribe(providerType: ProviderType | null | undefined): boolean {
  return !!providerType && TRANSCRIBING_PROVIDERS.includes(providerType);
}

/** Resolves the base URL a request would actually be posted to, defaults included. */
export function providerEndpoint(
  providerType: ProviderType | null | undefined,
  baseUrl: string | null | undefined
): string {
  const configured = (baseUrl ?? '').trim();
  const fallback = providerType ? (PROVIDER_META[providerType]?.defaultBaseUrl ?? '') : '';
  return (configured || fallback).replace(/\/+$/, '');
}

/** Hostname of an endpoint, or the raw string when it does not parse as a URL. */
export function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.toLowerCase();
  } catch {
    return endpoint;
  }
}

/**
 * True only when the endpoint is unambiguously this machine. Anything that does not parse,
 * or any name that could resolve elsewhere, is treated as remote — the safe answer here is
 * "audio would leave the device".
 */
export function isLoopbackEndpoint(endpoint: string): boolean {
  const host = endpointHost(endpoint).replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1'
  );
}

export interface TranscriptionSupport {
  /** True when a recording may be started at all. */
  ok: boolean;
  /** True when the audio never leaves this machine. */
  onDevice: boolean;
  endpoint: string;
  host: string;
  /** Actionable reason, or a plain statement of where audio goes when `ok`. */
  message: string;
}

/**
 * Default-deny decision for push-to-talk (US-1501).
 *
 * Two separate consents are required before a microphone byte can be produced: the feature
 * itself must be on, and — when the transcription endpoint is NOT this machine — sending
 * audio off the device must be allowed explicitly. A refusal always names the next step.
 */
export function checkTranscriptionSupport(input: {
  enabled: boolean;
  providerType?: ProviderType | null;
  connectionName?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  allowRemoteAudio: boolean;
}): TranscriptionSupport {
  const endpoint = providerEndpoint(input.providerType, input.baseUrl);
  const host = endpoint ? endpointHost(endpoint) : '';
  const onDevice = !!endpoint && isLoopbackEndpoint(endpoint);
  const deny = (message: string): TranscriptionSupport => ({
    ok: false,
    onDevice,
    endpoint,
    host,
    message
  });

  if (!input.enabled) {
    return deny('Speaking to an agent is off. Turn on voice input in Settings → Voice.');
  }
  if (!input.providerType) {
    return deny('Choose a transcription connection in Settings → Voice before speaking.');
  }
  if (!providerCanTranscribe(input.providerType)) {
    const label = input.connectionName?.trim() || PROVIDER_META[input.providerType].name;
    return deny(
      `${label} cannot turn speech into text. Choose an OpenAI-compatible connection in Settings → Voice — a transcription server running on this machine works and keeps the audio here.`
    );
  }
  if (!input.model || !input.model.trim()) {
    return deny(
      'Set a transcription model in Settings → Voice (for example whisper-1) before speaking.'
    );
  }
  if (!endpoint) {
    return deny(
      'The transcription connection has no address. Set its base URL in Settings → Connections.'
    );
  }
  if (!onDevice && !input.allowRemoteAudio) {
    return deny(
      `Recording is off because ${host} is not on this machine. Allow sending audio to ${host} in Settings → Voice, or point the transcription connection at a local server.`
    );
  }
  return {
    ok: true,
    onDevice,
    endpoint,
    host,
    message: onDevice
      ? `Audio stays on this machine: it is sent to ${host} and nowhere else.`
      : `Audio is uploaded to ${host} to be turned into text.`
  };
}

/** One-line statement of where audio goes, for copy that must never be vague. */
export function describeAudioDestination(support: TranscriptionSupport): string {
  if (!support.endpoint) return 'No transcription endpoint is configured, so nothing is recorded.';
  return support.onDevice
    ? `Audio stays on this machine (${support.host}).`
    : `Audio leaves this machine and is uploaded to ${support.host}.`;
}

// ---------------------------------------------------------------------------
// Neural synthesis (US-1502)
// ---------------------------------------------------------------------------

/** Longest passage handed to a synthesis endpoint in one request. */
export const MAX_SYNTHESIS_CHARS = 2_000;
/** Hard ceiling on audio accepted back from a synthesis endpoint. */
export const MAX_SYNTHESIS_BYTES = 8 * 1024 * 1024;

/**
 * Voices published by the Kokoro/OpenAI-shaped `/audio/speech` servers this points at.
 *
 * A fixed list rather than a lookup because these endpoints have no voice-listing API, and
 * an empty picker would make the feature look broken. A voice not on the list can still be
 * typed in and is passed through untouched.
 */
export const NEURAL_VOICES: readonly { id: string; name: string; lang: string }[] = [
  { id: 'af_heart', name: 'Heart', lang: 'en-US' },
  { id: 'af_bella', name: 'Bella', lang: 'en-US' },
  { id: 'af_nicole', name: 'Nicole', lang: 'en-US' },
  { id: 'am_michael', name: 'Michael', lang: 'en-US' },
  { id: 'am_fenrir', name: 'Fenrir', lang: 'en-US' },
  { id: 'bf_emma', name: 'Emma', lang: 'en-GB' },
  { id: 'bf_isabella', name: 'Isabella', lang: 'en-GB' },
  { id: 'bm_george', name: 'George', lang: 'en-GB' },
  { id: 'bm_daniel', name: 'Daniel', lang: 'en-GB' }
];

/**
 * Provider types whose HTTP surface exposes an OpenAI-shaped `/audio/speech` endpoint.
 * Same set as transcription: they are all served by the one OpenAI-compatible client, and
 * they are how a user points this at a synthesis server running on their own machine.
 */
const SYNTHESIZING_PROVIDERS: readonly ProviderType[] = TRANSCRIBING_PROVIDERS;

export function providerCanSynthesize(providerType: ProviderType | null | undefined): boolean {
  return !!providerType && SYNTHESIZING_PROVIDERS.includes(providerType);
}

export interface SynthesisSupport {
  ok: boolean;
  endpoint: string;
  host: string;
  /** Actionable reason, or a statement of where the text goes when `ok`. */
  message: string;
}

/**
 * Default-deny decision for neural synthesis (US-1502).
 *
 * The loopback requirement is the point of this function, not an incidental check.
 * Synthesis sends the assistant's reply TEXT to the endpoint, and a reply can contain
 * anything the conversation contained, so an endpoint that is not demonstrably this
 * machine is refused outright — there is no consent that unlocks it here.
 */
export function checkSynthesisSupport(input: {
  engine: SpeechEngineKind;
  providerType?: ProviderType | null;
  connectionName?: string | null;
  baseUrl?: string | null;
  model?: string | null;
}): SynthesisSupport {
  const endpoint = providerEndpoint(input.providerType, input.baseUrl);
  const host = endpoint ? endpointHost(endpoint) : '';
  const deny = (message: string): SynthesisSupport => ({ ok: false, endpoint, host, message });

  if (input.engine !== 'neural') {
    return deny(
      'Replies are read by the platform voice. Choose a neural voice in Settings → Voice.'
    );
  }
  if (!input.providerType) {
    return deny('Choose a speech connection in Settings → Voice before using a neural voice.');
  }
  if (!providerCanSynthesize(input.providerType)) {
    const label = input.connectionName?.trim() || PROVIDER_META[input.providerType].name;
    return deny(
      `${label} cannot turn text into speech. Choose an OpenAI-compatible connection pointing at a synthesis server on this machine.`
    );
  }
  if (!input.model || !input.model.trim()) {
    return deny('Set a speech model in Settings → Voice (for example kokoro) before speaking.');
  }
  if (!endpoint) {
    return deny(
      'The speech connection has no address. Set its base URL in Settings → Connections.'
    );
  }
  if (!isLoopbackEndpoint(endpoint)) {
    return deny(
      `${host} is not on this machine, so it is refused: reading a reply aloud would send the reply text there. Point the speech connection at a synthesis server on this machine.`
    );
  }
  return {
    ok: true,
    endpoint,
    host,
    message: `Replies are spoken by ${host} on this machine; the text is sent nowhere else.`
  };
}

// ---------------------------------------------------------------------------
// Hands-free conversation (US-1503)
// ---------------------------------------------------------------------------

/**
 * Bounds on the hands-free loop.
 *
 * Every one of these exists to stop the loop running away: a turn ends itself on silence,
 * silence only counts after something was actually said, and a run of turns with nothing
 * to send stops the mode rather than reopening the microphone forever.
 */
export const HANDS_FREE = {
  /** RMS level (0..1) at or below which the microphone counts as silent. */
  silenceLevel: 0.02,
  /** Unbroken silence that ends a turn. */
  silenceHoldMs: 1_500,
  /** Speech needed before silence may end a turn, so a door slam is not a turn. */
  minSpeechMs: 400,
  /** Grace after the microphone opens, before silence counts at all. */
  leadInMs: 700,
  /** How often the level is sampled. */
  sampleMs: 100,
  /** Consecutive turns with nothing to send before the mode stops itself. */
  maxEmptyTurns: 3
} as const;

/** What the hands-free loop is doing, or why it is not listening. */
export type HandsFreeState =
  'off' | 'blocked' | 'approval' | 'speaking' | 'transcribing' | 'thinking' | 'listening';

export interface HandsFreeGate {
  /** Whether the microphone may be open right now. */
  listen: boolean;
  state: HandsFreeState;
  /** Sentence shown in the live region, so the mode is never ambiguous. */
  message: string;
}

/**
 * Default-deny decision for whether the hands-free loop may hold the microphone open
 * (US-1503).
 *
 * This is a pure function rather than a tangle of conditions in the composer because the
 * two rules that matter most are safety rules, and they have to be pinned by tests: the
 * microphone is closed while the agent is speaking, so a reply can never be transcribed
 * back into the next turn; and a tool waiting for approval pauses the loop, so a spoken
 * "yes" can never stand in for the explicit confirmation the broker is holding out for.
 */
export function handsFreeGate(input: {
  active: boolean;
  /** Whether dictation could run at all (platform recorder plus a transcription target). */
  supported: boolean;
  /** Why dictation is unavailable, when it is. */
  reason?: string | null;
  approvalPending: boolean;
  speaking: boolean;
  streaming: boolean;
  /** A turn is already being turned into text and sent. */
  busy: boolean;
}): HandsFreeGate {
  const closed = (state: HandsFreeState, message: string): HandsFreeGate => ({
    listen: false,
    state,
    message
  });

  if (!input.active) return closed('off', 'Hands-free is off.');
  if (!input.supported) {
    return closed(
      'blocked',
      input.reason?.trim() ||
        'Hands-free needs a working microphone and a transcription connection.'
    );
  }
  // Approval outranks everything else: the run is stopped on a decision only the user can
  // make, and saying it out loud is not that decision.
  if (input.approvalPending) {
    return closed(
      'approval',
      'A tool is waiting for your approval. Hands-free is paused — approve or reject it to carry on.'
    );
  }
  if (input.speaking) {
    return closed(
      'speaking',
      'The agent is speaking. The microphone is muted so the reply is not recorded back.'
    );
  }
  if (input.busy) return closed('transcribing', 'Turning what you said into text…');
  if (input.streaming) return closed('thinking', 'Waiting for the reply.');
  return {
    listen: true,
    state: 'listening',
    message: 'Listening — stop speaking and your turn is sent on its own.'
  };
}
