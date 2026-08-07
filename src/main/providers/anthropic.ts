import type { ChatMessage, ChatParams, ModelInfo } from '@shared/types';
import type { Provider, ProviderContext, StreamCallbacks, StreamOptions } from './types';
import { trimUrl } from './types';
import { httpError, streamSSE } from './stream';
import { AnthropicToolCallAccumulator, toAnthropicTools } from './toolCalls';

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_BASE = 'https://api.anthropic.com';
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Anthropic vision encoding (US-801): images are explicit `image` blocks carrying a
 * base64 source and an explicit `media_type`, and they are placed BEFORE the text block
 * as the Messages API documents. Text-only turns keep the plain string form.
 */
export function toAnthropicContent(message: ChatMessage): unknown {
  if (!message.images?.length) return message.content;
  return [
    ...message.images.map((image) => ({
      type: 'image',
      source: { type: 'base64', media_type: image.mediaType, data: image.data }
    })),
    ...(message.content ? [{ type: 'text', text: message.content }] : [])
  ];
}

export class AnthropicProvider implements Provider {
  readonly type = 'anthropic' as const;
  readonly supportsNativeTools = true;

  private headers(ctx: ProviderContext): Record<string, string> {
    return {
      'x-api-key': ctx.apiKey ?? '',
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json'
    };
  }

  async listModels(ctx: ProviderContext): Promise<ModelInfo[]> {
    const base = trimUrl(ctx.baseUrl, DEFAULT_BASE);
    const res = await fetch(`${base}/v1/models`, { headers: this.headers(ctx) });
    if (!res.ok) throw await httpError('Failed to list models', res);
    const json = (await res.json()) as {
      data?: Array<{ id: string; display_name?: string }>;
    };
    return (json.data ?? []).map((m) => ({ id: m.id, label: m.display_name }));
  }

  async streamChat(
    ctx: ProviderContext,
    model: string,
    messages: ChatMessage[],
    params: ChatParams | undefined,
    signal: AbortSignal,
    cb: StreamCallbacks,
    options?: StreamOptions
  ): Promise<void> {
    const base = trimUrl(ctx.baseUrl, DEFAULT_BASE);

    // Anthropic takes the system prompt as a top-level field.
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const convo = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: toAnthropicContent(m) }));

    const body: Record<string, unknown> = {
      model,
      max_tokens: params?.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: convo,
      stream: true
    };
    if (system) body.system = system;
    if (params?.temperature !== undefined) body.temperature = params.temperature;
    if (options?.tools?.length) body.tools = toAnthropicTools(options.tools);

    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: this.headers(ctx),
      body: JSON.stringify(body),
      signal
    });
    if (!res.ok) throw await httpError('Chat request failed', res);

    const toolCalls = new AnthropicToolCallAccumulator();
    for await (const data of streamSSE(res.body)) {
      let parsed: {
        type?: string;
        delta?: { type?: string; text?: string };
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
        if (parsed.delta.text) cb.onChunk(parsed.delta.text);
        continue;
      }
      // `tool_use` blocks arrive as content_block_start + input_json_delta fragments.
      toolCalls.push(parsed);
    }
    if (cb.onToolCall) {
      for (const call of toolCalls.drain()) cb.onToolCall(call);
    }
  }
}
