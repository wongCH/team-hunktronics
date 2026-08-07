import { promises as nodeFs } from 'fs';
import { basename } from 'path';
import type { ChatImage, ImageMediaType, ProviderType } from '@shared/types';
import { IMAGE_LIMITS, PROVIDER_META } from '@shared/types';

/**
 * Image attachments for vision models (US-801).
 *
 * Everything here treats an image as hostile input:
 *  - the format is decided by MAGIC BYTES, never by the file extension and never by a
 *    media type the renderer claims;
 *  - metadata segments (EXIF/GPS/XMP/comments) are removed before the bytes leave the
 *    machine, so a photo cannot leak a location to a provider;
 *  - per-image, per-message, and per-request byte ceilings are enforced;
 *  - no image byte is ever logged, traced, or persisted.
 *
 * An image is DATA. It never grants tool authority, never raises autonomy, and never
 * participates in approval decisions.
 */

/** First bytes that identify each allowed format. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const GIF87A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46];
const WEBP_SIGNATURE = [0x57, 0x45, 0x42, 0x50];

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/**
 * Identifies an image purely from its leading bytes.
 *
 * Returns `null` for anything that is not one of the four allowed formats, which is what
 * makes a renamed executable or a `.png` that is really a script fail closed.
 */
export function sniffImageMediaType(bytes: Uint8Array): ImageMediaType | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png';
  if (startsWith(bytes, JPEG_SIGNATURE)) return 'image/jpeg';
  if (startsWith(bytes, GIF87A_SIGNATURE) || startsWith(bytes, GIF89A_SIGNATURE)) {
    return 'image/gif';
  }
  if (startsWith(bytes, RIFF_SIGNATURE) && startsWith(bytes, WEBP_SIGNATURE, 8)) {
    return 'image/webp';
  }
  return null;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] +
    (bytes[offset + 1] << 8) +
    (bytes[offset + 2] << 16) +
    ((bytes[offset + 3] << 24) >>> 0)
  );
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function malformed(mediaType: ImageMediaType): Error {
  // Fail closed: an image whose container cannot be walked cannot be stripped, so it is
  // rejected rather than forwarded with its metadata intact.
  return new Error(`This ${mediaType.replace('image/', '').toUpperCase()} file is malformed.`);
}

/**
 * Drops every APPn (which is where EXIF, JFIF thumbnails, and XMP live) and COM segment,
 * then copies the entropy-coded image data verbatim from the start-of-scan marker.
 */
function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let cursor = 2;
  while (cursor + 4 <= bytes.length) {
    if (bytes[cursor] !== 0xff) throw malformed('image/jpeg');
    const marker = bytes[cursor + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(cursor, cursor + 2));
      cursor += 2;
      continue;
    }
    const length = (bytes[cursor + 2] << 8) + bytes[cursor + 3];
    if (length < 2 || cursor + 2 + length > bytes.length) throw malformed('image/jpeg');
    const isMetadata = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    if (!isMetadata) parts.push(bytes.subarray(cursor, cursor + 2 + length));
    cursor += 2 + length;
    if (marker === 0xda) {
      // Scan data follows the SOS header and is not segment-structured; copy the remainder.
      parts.push(bytes.subarray(cursor));
      cursor = bytes.length;
      break;
    }
  }
  return concat(parts);
}

/** PNG ancillary chunks that can carry EXIF, XMP, or free text. */
const PNG_METADATA_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt']);

function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let cursor = 8;
  while (cursor + 12 <= bytes.length) {
    const length = readUInt32BE(bytes, cursor);
    const end = cursor + 12 + length;
    if (length < 0 || end > bytes.length) throw malformed('image/png');
    const type = String.fromCharCode(...bytes.subarray(cursor + 4, cursor + 8));
    if (!PNG_METADATA_CHUNKS.has(type)) parts.push(bytes.subarray(cursor, end));
    cursor = end;
    if (type === 'IEND') break;
  }
  if (cursor !== bytes.length) throw malformed('image/png');
  return concat(parts);
}

/** RIFF chunks a WebP file may use to carry metadata. */
const WEBP_METADATA_CHUNKS = new Set(['EXIF', 'XMP ']);

function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  const declared = readUInt32LE(bytes, 4);
  if (declared + 8 > bytes.length) throw malformed('image/webp');
  const parts: Uint8Array[] = [];
  let cursor = 12;
  let payload = 4;
  while (cursor + 8 <= bytes.length) {
    const fourCC = String.fromCharCode(...bytes.subarray(cursor, cursor + 4));
    const size = readUInt32LE(bytes, cursor + 4);
    const padded = size + (size % 2);
    const end = cursor + 8 + padded;
    if (end > bytes.length) throw malformed('image/webp');
    if (!WEBP_METADATA_CHUNKS.has(fourCC)) {
      parts.push(bytes.subarray(cursor, end));
      payload += 8 + padded;
    }
    cursor = end;
  }
  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 12));
  header[4] = payload & 0xff;
  header[5] = (payload >> 8) & 0xff;
  header[6] = (payload >> 16) & 0xff;
  header[7] = (payload >>> 24) & 0xff;
  return concat([header, ...parts]);
}

/**
 * Removes metadata that could leak location or identity before an image is sent.
 *
 * GIF is returned unchanged: the format has no EXIF container. Everything else is walked
 * chunk by chunk, and an unwalkable file is rejected rather than forwarded.
 */
export function stripImageMetadata(bytes: Uint8Array, mediaType: ImageMediaType): Uint8Array {
  switch (mediaType) {
    case 'image/jpeg':
      return stripJpegMetadata(bytes);
    case 'image/png':
      return stripPngMetadata(bytes);
    case 'image/webp':
      return stripWebpMetadata(bytes);
    case 'image/gif':
      return bytes;
  }
}

/**
 * Conservative token cost of an image so it competes for the same model-aware budget as
 * text (US-1302). Real vendor pricing depends on pixel dimensions, which we deliberately
 * do not decode; over-estimating makes a request under-fill rather than overflow.
 */
export function estimateImageTokens(byteLength: number): number {
  const base = 85;
  const perKib = Math.ceil(Math.max(0, byteLength) / 1024);
  return Math.min(2_000, base + perKib);
}

/** How a provider carries image content, or `null` when it has no vision path at all. */
const PROVIDER_IMAGE_FORMAT: Record<ProviderType, 'openai' | 'anthropic' | 'ollama' | null> = {
  openai: 'openai',
  'github-models': 'openai',
  'lm-studio': 'openai',
  'openai-compatible': 'openai',
  anthropic: 'anthropic',
  ollama: 'ollama',
  // The experimental Copilot bridge proxies text completions only; it has no verified
  // image-part contract here, so images are refused instead of sent malformed.
  copilot: null
};

export function providerImageFormat(
  providerType: ProviderType
): 'openai' | 'anthropic' | 'ollama' | null {
  return PROVIDER_IMAGE_FORMAT[providerType] ?? null;
}

/**
 * Model families known to accept images. Default-deny: an unrecognised model produces a
 * clear error rather than a silently dropped attachment or a malformed request.
 */
const VISION_MODEL_PATTERNS: RegExp[] = [
  // OpenAI
  /gpt-4o/,
  /gpt-4\.1/,
  /gpt-4-turbo/,
  /gpt-4-vision/,
  /gpt-5/,
  /\bo1\b/,
  /\bo3\b/,
  /\bo4\b/,
  // Anthropic (Claude 3 and later are all multimodal)
  /claude-3/,
  /claude-4/,
  /claude-sonnet/,
  /claude-opus/,
  /claude-haiku/,
  // Open-weight vision models commonly served locally
  /llava/,
  /llama-?3\.2-vision/,
  /llama-?4/,
  /moondream/,
  /minicpm-v/,
  /qwen2\.?5?-?vl/,
  /qwen3-?vl/,
  /gemma-?3/,
  /pixtral/,
  /mistral-small3/,
  /granite3\.\d-vision/,
  /internvl/,
  /phi-?3\.?5?-vision/,
  /phi-4-multimodal/,
  /gemini/,
  /vision/
];

/** Checked first: reasoning minis match a broader family pattern but take text only. */
const NO_VISION_MODEL_PATTERNS: RegExp[] = [/\bo1-mini\b/, /\bo3-mini\b/];

function normalizeModel(model: string): string {
  // Strip an `owner/` prefix (OpenRouter, GitHub Models) and a `:tag` suffix (Ollama).
  return model
    .toLowerCase()
    .replace(/^[^/]+\//, '')
    .split(':')[0]
    .trim();
}

/** True when the model id belongs to a family known to accept image input. */
export function modelSupportsVision(model: string | null | undefined): boolean {
  if (!model) return false;
  const normalized = normalizeModel(model);
  if (!normalized) return false;
  if (NO_VISION_MODEL_PATTERNS.some((pattern) => pattern.test(normalized))) return false;
  return VISION_MODEL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export interface VisionSupport {
  ok: boolean;
  /** Actionable text shown to the user when `ok` is false. */
  message: string;
}

/**
 * Decides whether images may be sent, and says exactly why not when they may not.
 *
 * The provider is checked before the model so a connection with no image transport gives
 * the transport reason rather than blaming the model.
 */
export function checkVisionSupport(providerType: ProviderType, model: string): VisionSupport {
  if (!providerImageFormat(providerType)) {
    const name = PROVIDER_META[providerType]?.name ?? providerType;
    return {
      ok: false,
      message: `${name} connections cannot send images. Switch to an OpenAI, Anthropic, Ollama, LM Studio, or OpenAI-compatible connection, or remove the attachment.`
    };
  }
  if (!modelSupportsVision(model)) {
    return {
      ok: false,
      message: `The model "${model}" has no known vision support, so the attached image cannot be sent. Choose a vision-capable model (for example gpt-4o, claude-3-5-sonnet, or llava) or remove the attachment.`
    };
  }
  return { ok: true, message: 'Vision input is supported.' };
}

/** Throws the actionable message from {@link checkVisionSupport} when images cannot be sent. */
export function assertVisionSupport(providerType: ProviderType, model: string): void {
  const support = checkVisionSupport(providerType, model);
  if (!support.ok) throw new Error(support.message);
}

/** Display name only: control characters removed, length bounded, never used as a path. */
export function safeImageName(value: string): string {
  // Backslashes are folded to `/` first so the guarantee does not depend on which platform
  // `basename` was built for: `..\..\evil.png` is reduced on macOS and Linux too.
  const cleaned = basename(value.replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  // `basename('..')` is `'..'`, which is a traversal token rather than a name.
  const named = /^\.+$/.test(cleaned) ? '' : cleaned;
  return (named || 'image').slice(0, IMAGE_LIMITS.maxNameLength);
}

function megabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function toAttachment(bytes: Uint8Array, mediaType: ImageMediaType, name: string): ChatImage {
  const sanitized = stripImageMetadata(bytes, mediaType);
  return {
    mediaType,
    data: Buffer.from(sanitized).toString('base64'),
    byteLength: sanitized.byteLength,
    name: safeImageName(name)
  };
}

/** Only the `fs` surface this module needs, so tests can supply a fake without touching disk. */
export interface ImageFileIo {
  realpath: (path: string) => Promise<string>;
  lstat: (path: string) => Promise<{ isFile: () => boolean; size: number }>;
  readFile: (path: string) => Promise<Buffer>;
}

const defaultIo: ImageFileIo = {
  realpath: (path) => nodeFs.realpath(path),
  lstat: (path) => nodeFs.lstat(path),
  readFile: (path) => nodeFs.readFile(path)
};

/**
 * Reads one image from a path that came from the Electron open dialog.
 *
 * The renderer never supplies a path. Confinement here means the path is resolved through
 * `realpath` first, so a symlink chosen in the dialog is followed once and then checked as
 * a REGULAR FILE — a device node, FIFO, or directory is refused. The size is checked before
 * and after the read so a file that grows between the two cannot bypass the ceiling.
 */
export async function readImageAttachment(
  filePath: string,
  io: ImageFileIo = defaultIo
): Promise<ChatImage> {
  const label = safeImageName(filePath);
  const resolved = await io.realpath(filePath);
  const stat = await io.lstat(resolved);
  if (!stat.isFile()) throw new Error(`${label} is not a regular file.`);
  if (stat.size === 0) throw new Error(`${label} is empty.`);
  if (stat.size > IMAGE_LIMITS.maxBytes) {
    throw new Error(
      `${label} is ${megabytes(stat.size)}, over the ${megabytes(IMAGE_LIMITS.maxBytes)} per-image limit.`
    );
  }
  const raw = await io.readFile(resolved);
  if (raw.byteLength > IMAGE_LIMITS.maxBytes) {
    throw new Error(
      `${label} is ${megabytes(raw.byteLength)}, over the ${megabytes(IMAGE_LIMITS.maxBytes)} per-image limit.`
    );
  }
  const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType) {
    throw new Error(`${label} is not a PNG, JPEG, GIF, or WebP image.`);
  }
  return toAttachment(bytes, mediaType, label);
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Re-validates attachments that crossed the IPC boundary (US-801).
 *
 * The renderer's `mediaType`, `byteLength`, and `name` are all discarded and recomputed:
 * the format is re-sniffed from the decoded bytes and the payload is re-encoded, so a
 * tampered payload cannot smuggle a non-image, an oversized blob, or a mislabelled format
 * into a provider request.
 */
export function normalizeImages(input: unknown): ChatImage[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('Invalid image attachments.');
  if (input.length > IMAGE_LIMITS.maxPerMessage) {
    throw new Error(`Attach at most ${IMAGE_LIMITS.maxPerMessage} images to one message.`);
  }
  const images: ChatImage[] = [];
  let total = 0;
  for (const entry of input) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid image attachment.');
    const value = entry as Partial<ChatImage>;
    if (typeof value.data !== 'string' || !value.data) {
      throw new Error('Invalid image attachment.');
    }
    // Reject on the encoded length before decoding, so an oversized payload is never
    // materialised as bytes just to be thrown away.
    if (value.data.length > Math.ceil(IMAGE_LIMITS.maxBytes / 3) * 4 + 4) {
      throw new Error(
        `An attachment is over the ${megabytes(IMAGE_LIMITS.maxBytes)} per-image limit.`
      );
    }
    if (!BASE64_PATTERN.test(value.data)) throw new Error('Image data is not valid base64.');
    const decoded = Buffer.from(value.data, 'base64');
    if (decoded.byteLength > IMAGE_LIMITS.maxBytes) {
      throw new Error(
        `An attachment is over the ${megabytes(IMAGE_LIMITS.maxBytes)} per-image limit.`
      );
    }
    const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
    const mediaType = sniffImageMediaType(bytes);
    if (!mediaType) throw new Error('Attachments must be PNG, JPEG, GIF, or WebP images.');
    const image = toAttachment(bytes, mediaType, typeof value.name === 'string' ? value.name : '');
    total += image.byteLength;
    if (total > IMAGE_LIMITS.maxTotalBytes) {
      throw new Error(
        `Attachments total more than the ${megabytes(IMAGE_LIMITS.maxTotalBytes)} per-request limit.`
      );
    }
    images.push(image);
  }
  return images;
}
