import type { ChatMessage, ChatParams, ModelInfo, ProviderType } from '@shared/types';
import type {
  Provider,
  ProviderContext,
  StreamCallbacks,
  StreamOptions,
  SynthesizedAudio,
  TranscriptionAudio
} from './types';
import { trimUrl } from './types';
import { httpError, streamSSE } from './stream';
import { OpenAIToolCallAccumulator, toOpenAITools } from './toolCalls';
import { readBoundedBytes, readBoundedText, redact } from '../mcpService';
import { MAX_SYNTHESIS_BYTES } from '@shared/voice';

export interface OpenAICompatOptions {
  baseUrl: string;
  headers: Record<string, string>;
}

const responsesOnlyModels = new Set<string>();
/**
 * Endpoints that answered a tool-enabled request with a rejection. Many self-hosted
 * OpenAI-compatible servers implement `/chat/completions` without function calling, so the
 * capability is remembered per base URL + model and the request is retried without tools.
 */
const noNativeToolModels = new Set<string>();
/** Base URLs answered by a whisper.cpp server, which serves `/inference`, not `/v1/...`. */
const whisperCppEndpoints = new Set<string>();

/**
 * whisper.cpp's `/inference`, which sits at the host root rather than under the API path.
 * Returns null for a base URL that does not parse, so the fallback is simply skipped.
 */
function whisperCppInferenceUrl(baseUrl: string): string | null {
  try {
    return `${new URL(baseUrl).origin}/inference`;
  } catch {
    return null;
  }
}

/** Recognize "this server does not do tools" as distinct from a genuine request error. */
export function isToolsUnsupportedError(status: number, message: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422 && status !== 501) return false;
  return /\b(tool|tools|tool_choice|function|functions|function_call)\b/i.test(message);
}

/** Exposed for tests: forget every cached capability downgrade. */
export function resetOpenAICapabilityCache(): void {
  responsesOnlyModels.clear();
  noNativeToolModels.clear();
  whisperCppEndpoints.clear();
}

/**
 * OpenAI-family vision encoding (US-801): a message with attachments becomes an array of
 * content parts, with each image inlined as a `data:` URL. Text-only messages keep the
 * plain string form so nothing changes for the overwhelmingly common case.
 */
export function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((message) => {
    if (!message.images?.length) return { role: message.role, content: message.content };
    return {
      role: message.role,
      content: [
        ...(message.content ? [{ type: 'text', text: message.content }] : []),
        ...message.images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.mediaType};base64,${image.data}` }
        }))
      ]
    };
  });
}

/** The same encoding for the `/responses` endpoint, which uses its own part type names. */
export function toResponsesInput(messages: ChatMessage[]): unknown[] {
  return messages.map((message) => {
    if (!message.images?.length) return { role: message.role, content: message.content };
    return {
      role: message.role,
      content: [
        ...(message.content ? [{ type: 'input_text', text: message.content }] : []),
        ...message.images.map((image) => ({
          type: 'input_image',
          image_url: `data:${image.mediaType};base64,${image.data}`
        }))
      ]
    };
  });
}

function isLocalQwenThinkingModel(opts: OpenAICompatOptions, model: string): boolean {
  try {
    const url = new URL(opts.baseUrl);
    const localLmStudio =
      url.port === '1234' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
    return localLmStudio && /(?:^|[/_-])qwen3(?:[.\-_]|$)/i.test(model);
  } catch {
    return false;
  }
}

/** Shared model listing for OpenAI-compatible `/models` endpoints. */
export async function openaiListModels(opts: OpenAICompatOptions): Promise<ModelInfo[]> {
  const res = await fetch(`${opts.baseUrl}/models`, { headers: opts.headers });
  if (!res.ok) throw await httpError('Failed to list models', res);
  const json = (await res.json()) as { data?: Array<{ id: string }> };
  const data = Array.isArray(json.data) ? json.data : [];
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const m of data) {
    if (m?.id && !seen.has(m.id)) {
      seen.add(m.id);
      out.push({ id: m.id });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Streaming for models exposed only through OpenAI's `/responses` endpoint. */
export async function openaiResponsesStream(
  opts: OpenAICompatOptions,
  model: string,
  messages: ChatMessage[],
  params: ChatParams | undefined,
  signal: AbortSignal,
  cb: StreamCallbacks
): Promise<void> {
  const body: Record<string, unknown> = {
    model,
    input: toResponsesInput(messages),
    stream: true
  };
  if (params?.temperature !== undefined) body.temperature = params.temperature;
  if (params?.maxTokens !== undefined) body.max_output_tokens = params.maxTokens;

  const res = await fetch(`${opts.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...opts.headers },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) throw await httpError('Responses request failed', res);

  for await (const data of streamSSE(res.body)) {
    if (data === '[DONE]') break;
    let parsed: { type?: string; delta?: string };
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    if (parsed.type === 'response.output_text.delta' && parsed.delta) {
      cb.onChunk(parsed.delta);
    }
  }
}

/** Shared streaming chat with a guarded fallback for Responses-only models. */
export async function openaiChatStream(
  opts: OpenAICompatOptions,
  model: string,
  messages: ChatMessage[],
  params: ChatParams | undefined,
  signal: AbortSignal,
  cb: StreamCallbacks,
  options?: StreamOptions
): Promise<void> {
  const capabilityKey = `${opts.baseUrl}\u0000${model}`;
  if (responsesOnlyModels.has(capabilityKey)) {
    return openaiResponsesStream(opts, model, messages, params, signal, cb);
  }

  const send = async (withTools: boolean): Promise<Response> => {
    const body: Record<string, unknown> = {
      model,
      messages: toOpenAIMessages(messages),
      stream: true
    };
    if (params?.temperature !== undefined) body.temperature = params.temperature;
    if (params?.maxTokens !== undefined) body.max_tokens = params.maxTokens;
    if (isLocalQwenThinkingModel(opts, model)) {
      body.chat_template_kwargs = { enable_thinking: false };
    }
    if (withTools) {
      body.tools = toOpenAITools(options!.tools!);
      body.tool_choice = 'auto';
    }
    return fetch(`${opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...opts.headers },
      body: JSON.stringify(body),
      signal
    });
  };

  let withTools = Boolean(options?.tools?.length) && !noNativeToolModels.has(capabilityKey);
  let res = await send(withTools);
  if (!res.ok) {
    const error = await httpError('Chat request failed', res);
    if (
      res.status === 400 &&
      /not accessible via the \/chat\/completions endpoint/i.test(error.message)
    ) {
      responsesOnlyModels.add(capabilityKey);
      return openaiResponsesStream(opts, model, messages, params, signal, cb);
    }
    // The server has no function calling. Downgrade to a plain completion so the run falls
    // back to the text-envelope transport instead of failing outright.
    if (withTools && isToolsUnsupportedError(res.status, error.message)) {
      noNativeToolModels.add(capabilityKey);
      withTools = false;
      res = await send(false);
      if (!res.ok) throw await httpError('Chat request failed', res);
    } else {
      throw error;
    }
  }

  const toolCalls = new OpenAIToolCallAccumulator();
  for await (const data of streamSSE(res.body)) {
    if (data === '[DONE]') break;
    let parsed: {
      choices?: Array<{
        delta?: { content?: string; tool_calls?: unknown };
        message?: { content?: string; tool_calls?: unknown };
        text?: string;
      }>;
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    const choice = parsed.choices?.[0];
    const delta = choice?.delta?.content ?? choice?.message?.content ?? choice?.text ?? '';
    if (delta) cb.onChunk(delta);
    if (withTools) {
      if (choice?.delta?.tool_calls !== undefined) toolCalls.push(choice.delta.tool_calls);
      else if (choice?.message?.tool_calls !== undefined) toolCalls.push(choice.message.tool_calls);
    }
  }
  if (withTools && cb.onToolCall) {
    for (const call of toolCalls.drain()) cb.onToolCall(call);
  }
}

function authHeaders(ctx: ProviderContext): Record<string, string> {
  const headers: Record<string, string> = {};
  if (ctx.apiKey) headers['authorization'] = `Bearer ${ctx.apiKey}`;
  return headers;
}

/**
 * Handles OpenAI, GitHub Models, and any generic OpenAI-compatible server.
 * The only differences are the base URL and whether a key is required,
 * both of which come from the connection config.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly supportsNativeTools = true;

  constructor(
    readonly type: ProviderType,
    private readonly fallbackBaseUrl: string
  ) {}

  private opts(ctx: ProviderContext): OpenAICompatOptions {
    return {
      baseUrl: trimUrl(ctx.baseUrl, this.fallbackBaseUrl),
      headers: authHeaders(ctx)
    };
  }

  listModels(ctx: ProviderContext): Promise<ModelInfo[]> {
    return openaiListModels(this.opts(ctx));
  }

  /**
   * OpenAI-shaped `/audio/transcriptions` (US-1501). This is the same credentialed
   * connection the user already configured — no new integration and no second key — and it
   * is what lets a transcription server on this machine keep the audio here.
   *
   * whisper.cpp's `whisper-server` — the obvious local transcriber on macOS — serves only
   * `/inference`, so a 404 falls back to it once and is remembered per endpoint, exactly as
   * the tool and Responses downgrades above are. Without this the one server most people
   * already have installed could not be used at all.
   *
   * The response is read with a hard ceiling and returned as raw text; redaction and the
   * transcript bound are applied by the caller, so one implementation owns both.
   */
  async transcribe(
    ctx: ProviderContext,
    model: string,
    audio: TranscriptionAudio,
    signal: AbortSignal
  ): Promise<string> {
    const { baseUrl, headers } = this.opts(ctx);
    // Rebuilt per attempt: a FormData body is consumed by the request that sends it.
    const form = (): FormData => {
      const body = new FormData();
      body.append('model', model);
      body.append('response_format', 'text');
      // `Uint8Array<ArrayBufferLike>` is not a `BlobPart`, because the buffer could in
      // principle be shared; the recorder never produces one, so copy into a plain buffer.
      const bytes = new Uint8Array(audio.bytes);
      body.append(
        'file',
        new Blob([bytes.buffer as ArrayBuffer], { type: audio.mediaType }),
        audio.fileName
      );
      return body;
    };
    const post = (url: string): Promise<Response> =>
      fetch(url, { method: 'POST', headers, body: form(), signal });

    const fallback = whisperCppInferenceUrl(baseUrl);
    let res =
      whisperCppEndpoints.has(baseUrl) && fallback
        ? await post(fallback)
        : await post(`${baseUrl}/audio/transcriptions`);
    if (res.status === 404 && fallback && !whisperCppEndpoints.has(baseUrl)) {
      const retry = await post(fallback);
      if (retry.ok) whisperCppEndpoints.add(baseUrl);
      res = retry;
    }
    const body = await readBoundedText(res);
    if (!res.ok) {
      throw new Error(`Transcription failed (${res.status}). ${redact(body).slice(0, 300)}`.trim());
    }
    // `response_format=text` returns a bare string, but a compatible server may still
    // answer with the JSON shape, so both are accepted rather than one being assumed.
    const trimmed = body.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { text?: unknown };
        if (typeof parsed.text === 'string') return parsed.text;
      } catch {
        // Fall through: an unparseable body is treated as the transcript itself.
      }
    }
    return trimmed;
  }

  /**
   * OpenAI-shaped `/audio/speech` (US-1502). The caller has already refused any endpoint
   * that is not on this machine, so the reply text handed over here never leaves the
   * device.
   *
   * The body is read with a hard ceiling because the response is audio: a server that
   * streams without a length would otherwise be able to fill memory one passage at a time.
   */
  async synthesize(
    ctx: ProviderContext,
    model: string,
    text: string,
    voice: string | null,
    signal: AbortSignal
  ): Promise<SynthesizedAudio> {
    const { baseUrl, headers } = this.opts(ctx);
    const res = await fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        input: text,
        voice: voice?.trim() || 'af_heart',
        response_format: 'mp3'
      }),
      signal
    });
    if (!res.ok) {
      const body = await readBoundedText(res);
      throw new Error(`Synthesis failed (${res.status}). ${redact(body).slice(0, 300)}`.trim());
    }
    const bytes = await readBoundedBytes(res, MAX_SYNTHESIS_BYTES);
    if (!bytes.byteLength) throw new Error('The synthesis endpoint returned no audio.');
    const mediaType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    return { mediaType: mediaType || 'audio/mpeg', bytes };
  }

  streamChat(
    ctx: ProviderContext,
    model: string,
    messages: ChatMessage[],
    params: ChatParams | undefined,
    signal: AbortSignal,
    cb: StreamCallbacks,
    options?: StreamOptions
  ): Promise<void> {
    return openaiChatStream(this.opts(ctx), model, messages, params, signal, cb, options);
  }
}
