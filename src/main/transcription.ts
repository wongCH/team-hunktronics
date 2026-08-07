// Turning one recorded dictation turn into text (US-1501).
//
// Audio is transient working data, so nothing here writes a file, keeps a buffer past the
// call, or logs a byte. The request is validated exactly like every other renderer payload
// (`validate*` in ipc.ts), the transcript comes back through the same `redact()` path the
// rest of the app uses, and it is bounded before it is shown or persisted — a dictated
// password would otherwise land in a conversation title.
import { redact } from './mcpService';
import { VOICE_LIMITS, normalizeAudioType, type VoiceAudioType } from '@shared/voice';

export interface TranscriptionRequest {
  /** Connection chosen in Settings → Voice. Never the active chat connection by accident. */
  connectionId: string;
  model: string;
  mediaType: VoiceAudioType;
  /** Base64 audio for this turn only. Discarded as soon as the request completes. */
  data: string;
  byteLength: number;
}

/** Base64 expands 3 bytes to 4 characters, so the encoded ceiling follows the byte one. */
const MAX_BASE64_CHARS = Math.ceil((VOICE_LIMITS.maxAudioBytes / 3) * 4) + 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Default-deny validation of the renderer's dictation payload.
 *
 * The renderer may propose a recording, never authority: the connection is looked up by id
 * against persisted state, the container must be on the shared allow-list, and the payload
 * must actually be base64 within the byte ceiling before a single byte is forwarded.
 */
export function validateTranscriptionRequest(input: unknown): TranscriptionRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid dictation payload.');
  }
  const value = input as Record<string, unknown>;
  const connectionId = typeof value.connectionId === 'string' ? value.connectionId.trim() : '';
  if (!connectionId || connectionId.length > 200)
    throw new Error('Invalid transcription connection.');
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!model || model.length > 200) throw new Error('Invalid transcription model.');
  const mediaType = normalizeAudioType(typeof value.mediaType === 'string' ? value.mediaType : '');
  if (!mediaType) throw new Error('Unsupported audio format.');
  const data = typeof value.data === 'string' ? value.data : '';
  if (!data) throw new Error('The recording was empty.');
  if (data.length > MAX_BASE64_CHARS || !BASE64.test(data)) {
    throw new Error('The recording is not usable audio.');
  }
  const byteLength = Math.floor((data.length * 3) / 4);
  if (byteLength > VOICE_LIMITS.maxAudioBytes) throw new Error('The recording is too long.');
  return { connectionId, model, mediaType, data, byteLength };
}

/**
 * Redacts, collapses and bounds a transcript before it reaches the composer or the store.
 * Whoever spoke may have read a key aloud, and a transcription endpoint is not trusted to
 * return something short.
 */
export function boundTranscript(raw: string): string {
  const collapsed = redact(String(raw ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > VOICE_LIMITS.maxTranscriptChars
    ? collapsed.slice(0, VOICE_LIMITS.maxTranscriptChars)
    : collapsed;
}
