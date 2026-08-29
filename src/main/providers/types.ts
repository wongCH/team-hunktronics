import type { ChatMessage, ChatParams, ModelInfo, ProviderType } from '@shared/types';

export interface ProviderContext {
  baseUrl?: string;
  apiKey?: string | null;
  /** Optional per-request extras (e.g. resolved Copilot token). */
  extra?: Record<string, string>;
}

/**
 * One tool advertised to a model through a provider's own function-calling API (US-901).
 * `name` is already provider-safe (`^[a-zA-Z0-9_-]{1,64}$`); the owning MCP server is
 * resolved from the run's bindings, never from anything the model emits.
 */
export interface NativeToolSpec {
  name: string;
  description?: string;
  /** JSON Schema for the arguments object, as advertised by the tool. */
  parameters?: unknown;
}

/**
 * One structured tool call emitted by a model. The arguments stay as RAW TEXT: they are
 * untrusted input and are only parsed, schema-checked, and approved further down the chain.
 */
export interface NativeToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

export interface StreamCallbacks {
  onChunk: (delta: string) => void;
  /** Invoked once per completed native tool call, after the stream ends. */
  onToolCall?: (call: NativeToolCall) => void;
}

export interface StreamOptions {
  /** Advertised only by providers whose `supportsNativeTools` is true; otherwise ignored. */
  tools?: NativeToolSpec[];
}

/**
 * One recorded dictation turn handed to a provider (US-1501). The bytes exist only for the
 * duration of the call: no provider writes them, caches them, or logs them.
 */
export interface TranscriptionAudio {
  /** Container mime type, already checked against the shared allow-list. */
  mediaType: string;
  /** File name used for the upload part. Derived from the container, never from the user. */
  fileName: string;
  bytes: Uint8Array;
}

/** One synthesised passage returned by a provider (US-1502). */
export interface SynthesizedAudio {
  mediaType: string;
  bytes: Uint8Array;
}

export interface Provider {
  readonly type: ProviderType;
  /** True when `streamChat` can advertise `options.tools` through the provider's own API. */
  readonly supportsNativeTools?: boolean;
  listModels(ctx: ProviderContext): Promise<ModelInfo[]>;
  /**
   * Turns speech into text. Optional: a provider that has no transcription endpoint simply
   * does not implement it, and the caller refuses the request with an actionable reason
   * rather than sending audio somewhere that cannot use it.
   */
  transcribe?(
    ctx: ProviderContext,
    model: string,
    audio: TranscriptionAudio,
    signal: AbortSignal
  ): Promise<string>;
  /**
   * Turns text into speech. Optional for the same reason as {@link Provider.transcribe}:
   * a provider with no synthesis endpoint does not implement it, and the caller refuses
   * rather than posting reply text somewhere that cannot use it.
   */
  synthesize?(
    ctx: ProviderContext,
    model: string,
    text: string,
    voice: string | null,
    signal: AbortSignal
  ): Promise<SynthesizedAudio>;
  streamChat(
    ctx: ProviderContext,
    model: string,
    messages: ChatMessage[],
    params: ChatParams | undefined,
    signal: AbortSignal,
    cb: StreamCallbacks,
    options?: StreamOptions
  ): Promise<void>;
}

/** Normalize a base URL by trimming a trailing slash. */
export function trimUrl(url: string | undefined, fallback: string): string {
  const value = (url && url.trim()) || fallback;
  return value.replace(/\/+$/, '');
}
