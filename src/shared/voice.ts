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
import type { ProviderType } from './types';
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

/** Resolves the base URL audio would actually be posted to, defaults included. */
export function transcriptionEndpoint(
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
  const endpoint = transcriptionEndpoint(input.providerType, input.baseUrl);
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
