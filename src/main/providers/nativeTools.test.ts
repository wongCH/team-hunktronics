import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { McpToolDescriptor } from '@shared/types';
import { AnthropicProvider } from './anthropic';
import { CopilotProvider } from './copilot';
import { GitHubModelsProvider } from './github-models';
import { OllamaProvider } from './ollama';
import { OpenAICompatibleProvider, resetOpenAICapabilityCache } from './openai-compatible';
import { getProvider } from './index';
import { buildNativeToolCatalog, resolveNativeToolCalls } from './toolCalls';
import type { NativeToolCall, NativeToolSpec, StreamCallbacks } from './types';

/**
 * Backlog coverage: US-901 native function calling, at the PROVIDER ADAPTER level.
 *
 * `toolCalls.test.ts` pins the pure translation units; this file drives the real
 * `streamChat` of every provider over a faked `fetch`, so it proves the wiring: that the
 * catalog reaches the wire in each vendor's own shape, that a call reassembled from
 * fragmented network chunks comes back intact, and that every malformed shape a model can
 * emit degrades into a message instead of a crash.
 *
 * No network is touched. `fetch` is stubbed and stream bodies are async iterables of
 * Uint8Array, exactly like the real WHATWG body.
 */

/** One SSE `data:` line per event, each delivered as its own network chunk. */
function sseBody(events: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return {
    async *[Symbol.asyncIterator]() {
      for (const e of events) yield enc.encode(`data: ${e}\n`);
    }
  } as unknown as ReadableStream<Uint8Array>;
}

/**
 * Deliver an arbitrary byte script, so a single SSE line can be split ACROSS network
 * chunks. Real sockets do this, and it is the case where a naive parser loses a fragment.
 */
function rawBody(pieces: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return {
    async *[Symbol.asyncIterator]() {
      for (const piece of pieces) yield enc.encode(piece);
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

/** Collects prose and structured tool calls the way `RunService` does. */
function collector(): StreamCallbacks & { text: () => string; calls: NativeToolCall[] } {
  let acc = '';
  const calls: NativeToolCall[] = [];
  return {
    onChunk: (d) => (acc += d),
    onToolCall: (call) => calls.push(call),
    text: () => acc,
    calls
  };
}

function descriptor(patch: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    serverId: 'work-iq',
    serverLabel: 'Microsoft Work IQ',
    name: 'fetch',
    description: 'Read Microsoft 365 resources by path.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    ...patch
  };
}

const CATALOG = buildNativeToolCatalog([descriptor()]);
const SPECS: NativeToolSpec[] = CATALOG.specs;

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  // The OpenAI adapter remembers per-endpoint capability downgrades across calls.
  resetOpenAICapabilityCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetOpenAICapabilityCache();
});

function sentBody(index = 0): Record<string, unknown> {
  return JSON.parse(fetchMock.mock.calls[index][1].body);
}

const signal = (): AbortSignal => new AbortController().signal;
const HI = [{ role: 'user' as const, content: 'Any mail from Sarah?' }];

describe('native tool advertisement — outgoing request shape (US-901)', () => {
  it('sends the OpenAI `tools`/`function` shape and lets the model choose', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });

    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      collector(),
      { tools: SPECS }
    );

    const body = sentBody();
    expect(body.tool_choice).toBe('auto');
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'fetch',
          description: '[Microsoft Work IQ] Read Microsoft 365 resources by path.',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path']
          }
        }
      }
    ]);
  });

  it('sends the same OpenAI shape for GitHub Models', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });

    await new GitHubModelsProvider().streamChat(
      { apiKey: 'ghp_1' },
      'openai/gpt-4o',
      HI,
      undefined,
      signal(),
      collector(),
      { tools: SPECS }
    );

    expect(fetchMock.mock.calls[0][0]).toBe('https://models.github.ai/inference/chat/completions');
    expect(sentBody().tools).toMatchObject([{ type: 'function', function: { name: 'fetch' } }]);
  });

  it('sends the same OpenAI shape for Copilot, after the token exchange', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'cop_1', expires_at: 1e10 }) })
      .mockResolvedValueOnce({ ok: true, body: sseBody(['[DONE]']) });

    await new CopilotProvider().streamChat(
      { apiKey: 'gho_1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      collector(),
      { tools: SPECS }
    );

    expect(fetchMock.mock.calls[1][0]).toBe('https://api.githubcopilot.com/chat/completions');
    expect(sentBody(1).tools).toMatchObject([{ type: 'function', function: { name: 'fetch' } }]);
  });

  it('sends the Anthropic flat `input_schema` shape, not `function`/`parameters`', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([JSON.stringify({ type: 'message_stop' })])
    });

    await new AnthropicProvider().streamChat(
      { apiKey: 'sk-ant-1' },
      'claude-3-5-sonnet-latest',
      HI,
      undefined,
      signal(),
      collector(),
      { tools: SPECS }
    );

    const body = sentBody();
    expect(body.tools).toEqual([
      {
        name: 'fetch',
        description: '[Microsoft Work IQ] Read Microsoft 365 resources by path.',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path']
        }
      }
    ]);
    expect(JSON.stringify(body.tools)).not.toContain('"parameters"');
    expect(JSON.stringify(body.tools)).not.toContain('"type":"function"');
  });

  it('sends the OpenAI function shape on the Ollama /api/chat body', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: ndjsonBody([JSON.stringify({ done: true })]) });

    await new OllamaProvider().streamChat(
      { baseUrl: 'http://localhost:11434' },
      'llama3.1',
      HI,
      undefined,
      signal(),
      collector(),
      { tools: SPECS }
    );

    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/api/chat');
    expect(sentBody().tools).toMatchObject([{ type: 'function', function: { name: 'fetch' } }]);
  });

  it('omits the tool fields entirely when the run advertises nothing', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });

    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      collector(),
      { tools: [] }
    );

    const body = sentBody();
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });
});

describe('streaming tool-call reassembly (US-901)', () => {
  it('rebuilds an OpenAI call whose arguments are split mid-JSON across chunks', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({ choices: [{ delta: { content: 'Checking your inbox. ' } }] }),
        JSON.stringify({
          choices: [
            { delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'fetch' } }] } }
          ]
        }),
        JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }]
        }),
        JSON.stringify({
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/me/m' } }] } }
          ]
        }),
        JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'essages"}' } }] } }]
        }),
        '[DONE]'
      ])
    });
    const cb = collector();

    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );

    expect(cb.text()).toBe('Checking your inbox. ');
    expect(cb.calls).toEqual([
      { id: 'call_a', name: 'fetch', argumentsText: '{"path":"/me/messages"}' }
    ]);
    expect(resolveNativeToolCalls(cb.calls, CATALOG.bindings, 4)).toEqual([
      {
        ok: true,
        callId: 'call_a',
        serverId: 'work-iq',
        tool: 'fetch',
        arguments: { path: '/me/messages' }
      }
    ]);
  });

  it('rebuilds a call when a single SSE line is split across network chunks', async () => {
    const event = JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_b', function: { name: 'fetch', arguments: '{"path":"/me"}' } }
            ]
          }
        }
      ]
    });
    const line = `data: ${event}\n`;
    fetchMock.mockResolvedValue({
      ok: true,
      body: rawBody([line.slice(0, 20), line.slice(20, 55), line.slice(55), 'data: [DONE]\n'])
    });
    const cb = collector();

    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );

    expect(cb.calls).toEqual([{ id: 'call_b', name: 'fetch', argumentsText: '{"path":"/me"}' }]);
  });

  it('rebuilds an Anthropic tool_use block from fragmented input_json_delta events', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
        JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Let me look.' }
        }),
        JSON.stringify({
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'fetch' }
        }),
        JSON.stringify({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"path"' }
        }),
        JSON.stringify({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: ':"/me/mes' }
        }),
        JSON.stringify({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: 'sages"}' }
        }),
        JSON.stringify({ type: 'message_stop' })
      ])
    });
    const cb = collector();

    await new AnthropicProvider().streamChat(
      { apiKey: 'sk-ant-1' },
      'claude-3-5-sonnet-latest',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );

    expect(cb.text()).toBe('Let me look.');
    expect(cb.calls).toEqual([
      { id: 'toolu_1', name: 'fetch', argumentsText: '{"path":"/me/messages"}' }
    ]);
  });

  it('reads a whole Ollama tool call off the streamed message', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: ndjsonBody([
        JSON.stringify({ message: { content: 'One moment. ' } }),
        JSON.stringify({
          message: { tool_calls: [{ function: { name: 'fetch', arguments: { path: '/me' } } }] }
        }),
        JSON.stringify({ done: true })
      ])
    });
    const cb = collector();

    await new OllamaProvider().streamChat(
      { baseUrl: 'http://localhost:11434' },
      'llama3.1',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );

    expect(cb.text()).toBe('One moment. ');
    expect(cb.calls).toEqual([
      { id: 'ollama_call_1', name: 'fetch', argumentsText: '{"path":"/me"}' }
    ]);
  });

  it('keeps two parallel OpenAI calls apart while their fragments interleave', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_x', function: { name: 'fetch', arguments: '{"pa' } },
                  { index: 1, id: 'call_y', function: { name: 'fetch', arguments: '{"pa' } }
                ]
              }
            }
          ]
        }),
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 1, function: { arguments: 'th":"/two"}' } },
                  { index: 0, function: { arguments: 'th":"/one"}' } }
                ]
              }
            }
          ]
        }),
        '[DONE]'
      ])
    });
    const cb = collector();

    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );

    expect(cb.calls).toEqual([
      { id: 'call_x', name: 'fetch', argumentsText: '{"path":"/one"}' },
      { id: 'call_y', name: 'fetch', argumentsText: '{"path":"/two"}' }
    ]);
  });
});

describe('malformed model output never breaks the run (US-901)', () => {
  /** Stream one OpenAI response and return what the run loop would see. */
  async function openaiRun(events: string[]) {
    fetchMock.mockResolvedValue({ ok: true, body: sseBody([...events, '[DONE]']) });
    const cb = collector();
    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );
    return { cb, resolved: resolveNativeToolCalls(cb.calls, CATALOG.bindings, 4) };
  }

  const toolDelta = (call: Record<string, unknown>): string =>
    JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] });

  it('reports arguments that are not valid JSON instead of throwing', async () => {
    const { cb, resolved } = await openaiRun([
      toolDelta({ index: 0, id: 'call_1', function: { name: 'fetch', arguments: '{"path": ' } })
    ]);

    // The provider still surfaces the call; the truncated text is rejected downstream.
    expect(cb.calls).toHaveLength(1);
    expect(resolved).toEqual([
      {
        ok: false,
        callId: 'call_1',
        name: 'fetch',
        error: expect.stringMatching(/not valid JSON.*Nothing was executed/i)
      }
    ]);
  });

  it('drops a tool call the stream never finished naming', async () => {
    const { cb, resolved } = await openaiRun([
      JSON.stringify({ choices: [{ delta: { content: 'Partial answer.' } }] }),
      toolDelta({ index: 0, id: 'call_partial', function: { arguments: '{"path":"/me"}' } })
    ]);

    expect(cb.text()).toBe('Partial answer.');
    expect(cb.calls).toEqual([]);
    expect(resolved).toEqual([]);
  });

  it('ignores a duplicate tool-call id and executes it only once', async () => {
    const calls: NativeToolCall[] = [
      { id: 'call_dup', name: 'fetch', argumentsText: '{"path":"/one"}' },
      { id: 'call_dup', name: 'fetch', argumentsText: '{"path":"/two"}' }
    ];

    const resolved = resolveNativeToolCalls(calls, CATALOG.bindings, 4);

    expect(resolved[0]).toMatchObject({ ok: true, arguments: { path: '/one' } });
    expect(resolved[1]).toMatchObject({
      ok: false,
      error: expect.stringMatching(/duplicate tool call id/i)
    });
  });

  it('refuses a tool name that was never advertised to the model', async () => {
    const { resolved } = await openaiRun([
      toolDelta({
        index: 0,
        id: 'call_rogue',
        function: { name: 'delete_everything', arguments: '{}' }
      })
    ]);

    expect(resolved).toEqual([
      {
        ok: false,
        callId: 'call_rogue',
        name: 'delete_everything',
        error: expect.stringMatching(/not in this run's tool catalog/i)
      }
    ]);
  });

  it('survives a stream of unparsable and empty tool payloads', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        'not json at all',
        JSON.stringify({ choices: [{ delta: { tool_calls: 'nonsense' } }] }),
        JSON.stringify({ choices: [{ delta: { tool_calls: [null, 42] } }] }),
        JSON.stringify({ choices: [{ delta: { content: 'Recovered.' } }] }),
        '[DONE]'
      ])
    });
    const cb = collector();

    await expect(
      new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
        { baseUrl: 'https://api.test/v1' },
        'gpt-4o',
        HI,
        undefined,
        signal(),
        cb,
        { tools: SPECS }
      )
    ).resolves.toBeUndefined();
    expect(cb.text()).toBe('Recovered.');
    expect(cb.calls).toEqual([]);
  });

  it('never resolves a call to a server the run did not advertise', async () => {
    // Two servers expose `fetch`; only the granted one is in the catalog, and the model
    // has no field with which to name the other.
    const granted = buildNativeToolCatalog([descriptor()]);
    const resolved = resolveNativeToolCalls(
      [{ id: 'c1', name: 'fetch', argumentsText: '{"serverId":"secret-server"}' }],
      granted.bindings,
      4
    );

    expect(resolved[0]).toMatchObject({ ok: true, serverId: 'work-iq', tool: 'fetch' });
  });
});

describe('fallback for a provider with no native tool support (US-901)', () => {
  it('retries without tools and streams text when the endpoint rejects tools', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () =>
          JSON.stringify({ error: { message: '"tools" is not supported by this model' } })
      })
      .mockResolvedValueOnce({
        ok: true,
        body: sseBody([
          JSON.stringify({
            choices: [{ delta: { content: '<mcp-call>{"calls":[]}</mcp-call>' } }]
          }),
          '[DONE]'
        ])
      });
    const cb = collector();
    const provider = new OpenAICompatibleProvider('openai-compatible', 'https://api.test/v1');

    await provider.streamChat(
      { baseUrl: 'https://legacy.test/v1' },
      'local-model',
      HI,
      undefined,
      signal(),
      cb,
      { tools: SPECS }
    );

    // The retry drops the tool fields, and the run continues on the text envelope route.
    expect(sentBody(0)).toHaveProperty('tools');
    expect(sentBody(1)).not.toHaveProperty('tools');
    expect(cb.text()).toBe('<mcp-call>{"calls":[]}</mcp-call>');
    expect(cb.calls).toEqual([]);
  });

  it('remembers the downgrade so the next request never advertises tools again', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: async () => 'unknown field: tool_choice'
      })
      .mockResolvedValue({ ok: true, body: sseBody(['[DONE]']) });
    const provider = new OpenAICompatibleProvider('openai-compatible', 'https://api.test/v1');
    const args = ['local-model', HI, undefined] as const;

    await provider.streamChat(
      { baseUrl: 'https://legacy.test/v1' },
      ...args,
      signal(),
      collector(),
      {
        tools: SPECS
      }
    );
    await provider.streamChat(
      { baseUrl: 'https://legacy.test/v1' },
      ...args,
      signal(),
      collector(),
      {
        tools: SPECS
      }
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sentBody(2)).not.toHaveProperty('tools');
  });

  it('still raises a genuine request error rather than silently downgrading', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => JSON.stringify({ error: { message: 'bad token' } })
    });

    await expect(
      new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
        { baseUrl: 'https://api.test/v1' },
        'gpt-4o',
        HI,
        undefined,
        signal(),
        collector(),
        { tools: SPECS }
      )
    ).rejects.toThrow(/401 bad token/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never emits a tool call when the run advertised no tools', async () => {
    // A model can volunteer `tool_calls` unprompted; without an advertised catalog the
    // adapter must not hand one to the run loop.
    fetchMock.mockResolvedValue({
      ok: true,
      body: sseBody([
        JSON.stringify({
          choices: [
            {
              delta: {
                content: 'Here.',
                tool_calls: [{ index: 0, id: 'x', function: { name: 'fetch', arguments: '{}' } }]
              }
            }
          ]
        }),
        '[DONE]'
      ])
    });
    const cb = collector();

    await new OpenAICompatibleProvider('openai', 'https://api.openai.com/v1').streamChat(
      { baseUrl: 'https://api.test/v1' },
      'gpt-4o',
      HI,
      undefined,
      signal(),
      cb
    );

    expect(cb.text()).toBe('Here.');
    expect(cb.calls).toEqual([]);
  });

  it('declares native tool support on every registered provider type', () => {
    // `ipc.ts` gates the catalog on this flag; a provider that drops it silently falls back
    // to the text envelope, so the flag is pinned rather than assumed.
    for (const type of [
      'ollama',
      'openai',
      'github-models',
      'lm-studio',
      'openai-compatible',
      'anthropic',
      'copilot'
    ] as const) {
      expect(getProvider(type).supportsNativeTools).toBe(true);
    }
  });
});
