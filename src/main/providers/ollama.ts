import type { ChatMessage, ChatParams, ModelInfo } from '@shared/types';
import type { Provider, ProviderContext, StreamCallbacks, StreamOptions } from './types';
import { trimUrl } from './types';
import { httpError, streamLines } from './stream';
import { OllamaToolCallAccumulator, toOllamaTools } from './toolCalls';

const DEFAULT_BASE = 'http://localhost:11434';

/**
 * Ollama vision encoding (US-801): the message keeps its plain `content` string and the
 * attachments ride alongside it in a bare `images` array of base64 payloads, with no
 * data-URL prefix and no media type — that is the shape `/api/chat` expects.
 */
export function toOllamaMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((message) =>
    message.images?.length
      ? {
          role: message.role,
          content: message.content,
          images: message.images.map((image) => image.data)
        }
      : { role: message.role, content: message.content }
  );
}

export class OllamaProvider implements Provider {
  readonly type = 'ollama' as const;
  readonly supportsNativeTools = true;

  async listModels(ctx: ProviderContext): Promise<ModelInfo[]> {
    const base = trimUrl(ctx.baseUrl, DEFAULT_BASE);
    const res = await fetch(`${base}/api/tags`);
    if (!res.ok) throw await httpError('Failed to reach Ollama', res);
    const json = (await res.json()) as { models?: Array<{ name: string }> };
    return (json.models ?? []).map((m) => ({ id: m.name }));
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
    const options_: Record<string, unknown> = {};
    if (params?.temperature !== undefined) options_.temperature = params.temperature;
    if (params?.maxTokens !== undefined) options_.num_predict = params.maxTokens;

    const body: Record<string, unknown> = {
      model,
      messages: toOllamaMessages(messages),
      stream: true,
      options: options_
    };
    if (options?.tools?.length) body.tools = toOllamaTools(options.tools);

    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal
    });
    if (!res.ok) throw await httpError('Chat request failed', res);

    const toolCalls = new OllamaToolCallAccumulator();
    // Ollama streams newline-delimited JSON objects.
    for await (const line of streamLines(res.body)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: {
        message?: { content?: string; tool_calls?: unknown };
        done?: boolean;
        error?: string;
      };
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (parsed.error) throw new Error(parsed.error);
      if (parsed.message?.content) cb.onChunk(parsed.message.content);
      // Ollama returns whole tool calls on the message, not as fragments.
      if (parsed.message) toolCalls.push(parsed.message);
      if (parsed.done) break;
    }
    if (cb.onToolCall) {
      for (const call of toolCalls.drain()) cb.onToolCall(call);
    }
  }
}
