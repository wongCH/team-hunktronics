// Vision capability rules for image attachments (US-801).
//
// This lives in `shared` because both sides need the same answer for different reasons:
// the main process REFUSES a request whose target cannot carry images, and the composer
// EXPLAINS why the attach control is unavailable before the user picks a file. Duplicating
// the tables would let the UI offer an attachment the run then rejects.
//
// Nothing here touches the filesystem or an image byte: it is a pure decision over a
// provider type and a model id, and it is default-deny.
import type { ProviderType } from './types';
import { PROVIDER_META } from './types';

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
