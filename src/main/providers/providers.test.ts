import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ChatImage, ChatMessage } from '@shared/types';
import { trimUrl } from './types';
import { getProvider } from './index';
import {
  openaiListModels,
  openaiChatStream,
  openaiResponsesStream,
  toOpenAIMessages,
  toResponsesInput,
  OpenAICompatibleProvider,
  resetOpenAICapabilityCache
} from './openai-compatible';
import { OllamaProvider, toOllamaMessages } from './ollama';
import { AnthropicProvider, toAnthropicContent } from './anthropic';
import { GitHubModelsProvider } from './github-models';
import type { StreamCallbacks } from './types';

/**
 * Backlog coverage: US-103 (model discovery), US-301 (streaming chat) at the
 * provider-adapter level. `fetch` is mocked; no network calls are made.
 */

function sseBody(events: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return {
    async *[Symbol.asyncIterator]() {
      for (const e of events) yield enc.encode(`data: ${e}\n`);
    }
  } as unknown as ReadableStream<Uint8Array>;
}

function ndjsonBody(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return {
    async *[Symbol.asyncIterator]() {
      for (const l of lines) yield enc.encode(l + '\n');
    }
  } as unknown as ReadableStream<Uint8Array>;
}

function collector(): StreamCallbacks & { text: () => string } {
  let acc = '';
  return { onChunk: (d) => (acc += d), text: () => acc };
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  resetOpenAICapabilityCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Backlog coverage: US-1501 — the local transcriber people actually have.
 *
 * whisper.cpp's server exposes `/inference` and nothing under `/v1`, so without this
 * fallback the one speech-to-text server that installs in a single `brew install` could
 * not be used at all.
 */
describe('transcription endpoint fallback (US-1501)', () => {
  const audio = { mediaType: 'audio/wav', fileName: 'dictation.wav', bytes: new Uint8Array([1]) };
  const provider = new OpenAICompatibleProvider('openai-compatible', 'https://api.test/v1');
  const ctx = { baseUrl: 'http://127.0.0.1:8081/v1' };

  it('uses the OpenAI path when the server has one', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => 'hello there' });
    const text = await provider.transcribe(ctx, 'whisper-1', audio, new AbortController().signal);
    expect(text).toBe('hello there');
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      'http://127.0.0.1:8081/v1/audio/transcriptions'
    ]);
  });

  it('falls back to whisper.cpp /inference at the host root on a 404', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'File Not Found' })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => ' testing 123.' });
    const text = await provider.transcribe(ctx, 'whisper-1', audio, new AbortController().signal);
    expect(text).toBe('testing 123.');
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      'http://127.0.0.1:8081/v1/audio/transcriptions',
      'http://127.0.0.1:8081/inference'
    ]);
  });

  it('remembers the fallback, so later turns cost one request', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => '' })
      .mockResolvedValue({ ok: true, status: 200, text: async () => 'again' });
    await provider.transcribe(ctx, 'whisper-1', audio, new AbortController().signal);
    fetchMock.mockClear();
    await provider.transcribe(ctx, 'whisper-1', audio, new AbortController().signal);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      'http://127.0.0.1:8081/inference'
    ]);
  });

  it('reports a genuine failure rather than retrying forever', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, text: async () => 'nope' });
    await expect(
      provider.transcribe(ctx, 'whisper-1', audio, new AbortController().signal)
    ).rejects.toThrow(/Transcription failed \(404\)/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('trimUrl', () => {
  it('trims trailing slashes', () => {
    expect(trimUrl('https://x.test/v1/', 'fb')).toBe('https://x.test/v1');
    expect(trimUrl('https://x.test///', 'fb')).toBe('https://x.test');
  });

  it('uses the fallback for empty / undefined input', () => {
    expect(trimUrl(undefined, 'https://fallback')).toBe('https://fallback');
    expect(trimUrl('   ', 'https://fallback')).toBe('https://fallback');
  });
});

describe('provider registry', () => {
  it('resolves each known provider type', () => {
    expect(getProvider('ollama')).toBeInstanceOf(OllamaProvider);
    expect(getProvider('anthropic')).toBeInstanceOf(AnthropicProvider);
    expect(getProvider('openai')).toBeInstanceOf(OpenAICompatibleProvider);
    expect(getProvider('github-models')).toBeInstanceOf(GitHubModelsProvider);
    expect(getProvider('lm-studio')).toBeInstanceOf(OpenAICompatibleProvider);
    expect(getProvider('openai-compatible')).toBeInstanceOf(OpenAICompatibleProvider);
  });

  it('uses the LM Studio local server without authorization', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });

    await getProvider('lm-studio').listModels({});

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:1234/v1/models', {
      headers: {}
    });
  });

  it('throws for an unknown provider type', () => {
    // @ts-expect-error intentional invalid type
    expect(() => getProvider('bogus')).toThrow(/Unknown provider/);
  });
});

describe('OpenAI-compatible — model discovery (US-103)', () => {
  it('lists and alphabetically sorts models', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'gpt-4o' }, { id: 'gpt-3.5' }, { id: 'o3-mini' }] })
    });
    const models = await openaiListModels({ baseUrl: 'https://api.test/v1', headers: {} });
    expect(models.map((m) => m.id)).toEqual(['gpt-3.5', 'gpt-4o', 'o3-mini']);
  });

  it('throws a descriptive error on a non-OK response', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => JSON.stringify({ error: { message: 'bad token' } })
    });
    await expect(openaiListModels({ baseUrl: 'https://api.test/v1', headers: {} })).rejects.toThrow(
      /Failed to list models: 401 bad token/
    );
  });

  it('sends a bearer token when a key is present', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });
    const provider = new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1');
    await provider.listModels({ apiKey: 'sk-123' });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.authorization).toBe('Bearer sk-123');
  });
});

describe('OpenAI-compatible — streaming chat (US-301)', () => {
  it('accumulates delta content and stops at [DONE]', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] }),
        JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }),
        '[DONE]',
        JSON.stringify({ choices: [{ delta: { content: 'IGNORED' } }] })
      ])
    });
    const cb = collector();
    await openaiChatStream(
      { baseUrl: 'https://api.test/v1', headers: {} },
      'gpt-4o',
      [{ role: 'user', content: 'hi' }],
      undefined,
      new AbortController().signal,
      cb
    );
    expect(cb.text()).toBe('Hello');
  });

  it('forwards temperature and max_tokens into the request body', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });
    await openaiChatStream(
      { baseUrl: 'https://api.test/v1', headers: {} },
      'gpt-4o',
      [{ role: 'user', content: 'hi' }],
      { temperature: 0.2, maxTokens: 256 },
      new AbortController().signal,
      collector()
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.test/v1/chat/completions');
    const sent = JSON.parse(init.body);
    expect(sent).toMatchObject({
      model: 'gpt-4o',
      stream: true,
      temperature: 0.2,
      max_tokens: 256
    });
  });

  it('disables extended thinking for local Qwen 3 models', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });

    await openaiChatStream(
      { baseUrl: 'http://127.0.0.1:1234/v1', headers: {} },
      'qwen/qwen3.6-27b',
      [{ role: 'user', content: 'hi' }],
      undefined,
      new AbortController().signal,
      collector()
    );

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      chat_template_kwargs: { enable_thinking: false }
    });
  });

  it('streams Responses API output text deltas', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({ type: 'response.output_text.delta', delta: 'Hello ' }),
        JSON.stringify({ type: 'response.output_text.delta', delta: 'there' }),
        JSON.stringify({ type: 'response.completed' })
      ])
    });
    const cb = collector();

    await openaiResponsesStream(
      { baseUrl: 'https://responses.test/v1', headers: {} },
      'gpt-5.6-sol',
      [{ role: 'user', content: 'hi' }],
      { maxTokens: 128 },
      new AbortController().signal,
      cb
    );

    expect(cb.text()).toBe('Hello there');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://responses.test/v1/responses');
    expect(JSON.parse(init.body)).toMatchObject({
      model: 'gpt-5.6-sol',
      input: [{ role: 'user', content: 'hi' }],
      stream: true,
      max_output_tokens: 128
    });
  });

  it('falls back once and remembers Responses-only models', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () =>
          JSON.stringify({
            error: {
              message: 'model "gpt-5.6-sol" is not accessible via the /chat/completions endpoint'
            }
          })
      })
      .mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          JSON.stringify({ type: 'response.output_text.delta', delta: 'First' }),
          JSON.stringify({ type: 'response.completed' })
        ])
      })
      .mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          JSON.stringify({ type: 'response.output_text.delta', delta: 'Second' }),
          JSON.stringify({ type: 'response.completed' })
        ])
      });
    const opts = { baseUrl: 'https://fallback.test/v1', headers: {} };
    const first = collector();
    const second = collector();

    await openaiChatStream(
      opts,
      'gpt-5.6-sol',
      [{ role: 'user', content: 'hi' }],
      undefined,
      new AbortController().signal,
      first
    );
    await openaiChatStream(
      opts,
      'gpt-5.6-sol',
      [{ role: 'user', content: 'again' }],
      undefined,
      new AbortController().signal,
      second
    );

    expect(first.text()).toBe('First');
    expect(second.text()).toBe('Second');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://fallback.test/v1/chat/completions',
      'https://fallback.test/v1/responses',
      'https://fallback.test/v1/responses'
    ]);
  });
});

describe('Ollama provider', () => {
  it('maps /api/tags names to model ids', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ models: [{ name: 'llama3.1' }, { name: 'qwen2.5' }] })
    });
    const models = await new OllamaProvider().listModels({ baseUrl: 'http://localhost:11434' });
    expect(models.map((m) => m.id)).toEqual(['llama3.1', 'qwen2.5']);
  });

  it('streams newline-delimited JSON message content until done', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: ndjsonBody([
        JSON.stringify({ message: { content: 'Hi ' } }),
        JSON.stringify({ message: { content: 'there' } }),
        JSON.stringify({ done: true })
      ])
    });
    const cb = collector();
    await new OllamaProvider().streamChat(
      { baseUrl: 'http://localhost:11434' },
      'llama3.1',
      [{ role: 'user', content: 'hi' }],
      undefined,
      new AbortController().signal,
      cb
    );
    expect(cb.text()).toBe('Hi there');
  });

  it('throws when a stream chunk reports an error', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: ndjsonBody([JSON.stringify({ error: 'model not found' })])
    });
    await expect(
      new OllamaProvider().streamChat(
        {},
        'missing',
        [{ role: 'user', content: 'hi' }],
        undefined,
        new AbortController().signal,
        collector()
      )
    ).rejects.toThrow('model not found');
  });
});

describe('Anthropic provider (US-301)', () => {
  it('lists models with id + display label and sends the x-api-key header', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'claude-3-5-sonnet-latest', display_name: 'Claude 3.5 Sonnet' }]
      })
    });
    const models = await new AnthropicProvider().listModels({ apiKey: 'sk-ant-1' });
    expect(models).toEqual([{ id: 'claude-3-5-sonnet-latest', label: 'Claude 3.5 Sonnet' }]);
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers['x-api-key']).toBe('sk-ant-1');
    expect(init.headers['anthropic-version']).toBeTruthy();
  });

  it('lifts the system prompt out of messages and accumulates text deltas', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } }),
        JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } }),
        JSON.stringify({ type: 'message_stop' })
      ])
    });
    const cb = collector();
    await new AnthropicProvider().streamChat(
      { apiKey: 'sk-ant-1' },
      'claude-3-5-sonnet-latest',
      [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'hi' }
      ],
      { maxTokens: 512 },
      new AbortController().signal,
      cb
    );
    expect(cb.text()).toBe('Hello');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/v1\/messages$/);
    const sent = JSON.parse(init.body);
    expect(sent.system).toBe('Be terse.');
    expect(sent.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(sent).toMatchObject({ stream: true, max_tokens: 512 });
  });
});

/**
 * Backlog coverage: US-801 (vision attachments) at the provider-adapter level. The bytes
 * are already sanitized by `imageAttachments`; what matters here is that each provider
 * receives its own documented wire shape and that a text-only turn is untouched.
 */
describe('image encoding per provider (US-801)', () => {
  const PNG: ChatImage = {
    mediaType: 'image/png',
    data: 'iVBORw0KGgoAAAA=',
    byteLength: 12,
    name: 'chart.png'
  };
  const JPEG: ChatImage = {
    mediaType: 'image/jpeg',
    data: '/9j/4AAQSkZJRg==',
    byteLength: 12,
    name: 'photo.jpg'
  };
  const withImages: ChatMessage = {
    role: 'user',
    content: 'What is in these?',
    images: [PNG, JPEG]
  };
  const textOnly: ChatMessage[] = [
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: 'hi' }
  ];

  describe('OpenAI family', () => {
    it('emits image_url content parts with a data URL carrying the media type', () => {
      expect(toOpenAIMessages([withImages])).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in these?' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.data}` } },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG.data}` } }
          ]
        }
      ]);
    });

    it('omits the text part when the turn is images only', () => {
      const [message] = toOpenAIMessages([{ role: 'user', content: '', images: [PNG] }]) as Array<{
        content: Array<{ type: string }>;
      }>;
      expect(message.content.map((part) => part.type)).toEqual(['image_url']);
    });

    it('leaves text-only messages as plain strings', () => {
      expect(toOpenAIMessages(textOnly)).toEqual(textOnly);
      expect(toOpenAIMessages([{ role: 'user', content: 'hi', images: [] }])).toEqual([
        { role: 'user', content: 'hi' }
      ]);
    });

    it('uses the Responses part names on the /responses endpoint', () => {
      expect(toResponsesInput([withImages])).toEqual([
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'What is in these?' },
            { type: 'input_image', image_url: `data:image/png;base64,${PNG.data}` },
            { type: 'input_image', image_url: `data:image/jpeg;base64,${JPEG.data}` }
          ]
        }
      ]);
      expect(toResponsesInput(textOnly)).toEqual(textOnly);
    });

    it('sends the encoded parts in a real /chat/completions body', async () => {
      fetchMock.mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });
      await openaiChatStream(
        { baseUrl: 'https://api.test/v1', headers: {} },
        'gpt-4o',
        [withImages],
        undefined,
        new AbortController().signal,
        collector()
      );
      const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(sent.messages).toEqual(toOpenAIMessages([withImages]));
    });

    it('sends the encoded parts in a real /responses body', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        body: sseBody([JSON.stringify({ type: 'response.completed' })])
      });
      await openaiResponsesStream(
        { baseUrl: 'https://api.test/v1', headers: {} },
        'gpt-5.6-sol',
        [withImages],
        undefined,
        new AbortController().signal,
        collector()
      );
      const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(sent.input).toEqual(toResponsesInput([withImages]));
    });
  });

  describe('Anthropic', () => {
    it('emits base64 image blocks with an explicit media type, before the text block', () => {
      expect(toAnthropicContent(withImages)).toEqual([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.data } },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG.data } },
        { type: 'text', text: 'What is in these?' }
      ]);
    });

    it('never prefixes the payload with a data URL', () => {
      const blocks = toAnthropicContent(withImages) as Array<{
        source?: { data?: string };
      }>;
      for (const block of blocks) {
        expect(block.source?.data ?? '').not.toContain('data:');
        expect(block.source?.data ?? '').not.toContain('base64,');
      }
    });

    it('omits the text block when the turn is images only', () => {
      expect(toAnthropicContent({ role: 'user', content: '', images: [PNG] })).toEqual([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.data } }
      ]);
    });

    it('keeps a text-only turn as a plain string', () => {
      expect(toAnthropicContent({ role: 'user', content: 'hi' })).toBe('hi');
      expect(toAnthropicContent({ role: 'user', content: 'hi', images: [] })).toBe('hi');
    });

    it('sends the blocks in a real /v1/messages body', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        body: sseBody([JSON.stringify({ type: 'message_stop' })])
      });
      await new AnthropicProvider().streamChat(
        { apiKey: 'sk-ant-1' },
        'claude-3-5-sonnet-latest',
        [{ role: 'system', content: 'Be terse.' }, withImages],
        undefined,
        new AbortController().signal,
        collector()
      );
      const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(sent.messages).toEqual([{ role: 'user', content: toAnthropicContent(withImages) }]);
      // The system prompt is still lifted out and never becomes an image block.
      expect(sent.system).toBe('Be terse.');
    });
  });

  describe('Ollama', () => {
    it('keeps the plain content string and carries bare base64 in an images array', () => {
      expect(toOllamaMessages([withImages])).toEqual([
        {
          role: 'user',
          content: 'What is in these?',
          images: [PNG.data, JPEG.data]
        }
      ]);
    });

    it('never adds a data URL prefix or a media type', () => {
      const [message] = toOllamaMessages([withImages]) as Array<{ images: string[] }>;
      for (const data of message.images) {
        expect(data).not.toContain('data:');
        expect(data).not.toContain('image/');
      }
    });

    it('omits the images key entirely for a text-only turn', () => {
      expect(toOllamaMessages(textOnly)).toEqual(textOnly);
      expect(toOllamaMessages([{ role: 'user', content: 'hi', images: [] }])).toEqual([
        { role: 'user', content: 'hi' }
      ]);
    });

    it('sends the array in a real /api/chat body', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        body: ndjsonBody([JSON.stringify({ done: true })])
      });
      await new OllamaProvider().streamChat(
        { baseUrl: 'http://localhost:11434' },
        'llava:13b',
        [withImages],
        undefined,
        new AbortController().signal,
        collector()
      );
      const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(sent.messages).toEqual(toOllamaMessages([withImages]));
    });
  });
});
