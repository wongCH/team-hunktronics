import { describe, it, expect } from 'vitest';
import type { McpToolDescriptor } from '@shared/types';
import {
  AnthropicToolCallAccumulator,
  MAX_NATIVE_ARGUMENT_CHARS,
  MAX_NATIVE_TOOL_CALL_SLOTS,
  MAX_NATIVE_TOOL_NAME_CHARS,
  MAX_NATIVE_TOOLS,
  OllamaToolCallAccumulator,
  OpenAIToolCallAccumulator,
  buildNativeToolCatalog,
  normalizeArgumentSchema,
  resolveNativeToolCalls,
  toAnthropicTools,
  toOllamaTools,
  toOpenAITools
} from './toolCalls';

/**
 * Backlog coverage: US-901 native function calling. These tests cover how each provider
 * family serializes the tool catalog and how model-emitted tool calls are parsed back —
 * including every malformed shape a model can produce.
 */

function descriptor(patch: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    serverId: 'srv-1',
    serverLabel: 'Files',
    name: 'read_file',
    description: 'Read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    ...patch
  };
}

describe('buildNativeToolCatalog', () => {
  it('generates a provider-safe name and binds it back to the server/tool pair', () => {
    const { specs, bindings } = buildNativeToolCatalog([descriptor()]);
    expect(specs).toHaveLength(1);
    expect(specs[0].name).toBe('read_file');
    expect(specs[0].description).toContain('[Files]');
    expect(bindings.get('read_file')).toEqual({ serverId: 'srv-1', tool: 'read_file' });
  });

  it('sanitizes characters providers reject and truncates long names', () => {
    const long = 'a'.repeat(120);
    const { specs, bindings } = buildNativeToolCatalog([
      descriptor({ name: 'files/read file!' }),
      descriptor({ name: long, serverId: 'srv-2' })
    ]);
    expect(specs[0].name).toBe('files_read_file_');
    expect(specs[0].name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(specs[1].name).toHaveLength(MAX_NATIVE_TOOL_NAME_CHARS);
    // The original, unsanitized tool name is what actually gets called.
    expect(bindings.get(specs[0].name)).toEqual({ serverId: 'srv-1', tool: 'files/read file!' });
    expect(bindings.get(specs[1].name)?.tool).toBe(long);
  });

  it('disambiguates the same tool name on two servers', () => {
    const { specs, bindings } = buildNativeToolCatalog([
      descriptor({ serverId: 'srv-1' }),
      descriptor({ serverId: 'srv-2' })
    ]);
    expect(specs.map((s) => s.name)).toEqual(['read_file', 'read_file_2']);
    expect(bindings.get('read_file')?.serverId).toBe('srv-1');
    expect(bindings.get('read_file_2')?.serverId).toBe('srv-2');
  });

  it('skips unusable descriptors and caps the advertised catalog', () => {
    const many = Array.from({ length: MAX_NATIVE_TOOLS + 10 }, (_, i) =>
      descriptor({ name: `tool_${i}` })
    );
    const { specs } = buildNativeToolCatalog([
      descriptor({ name: '   ' }),
      ...many,
      descriptor({ name: undefined as unknown as string })
    ]);
    expect(specs).toHaveLength(MAX_NATIVE_TOOLS);
  });

  it('replaces a missing or non-object argument schema with an empty object schema', () => {
    const { specs } = buildNativeToolCatalog([
      descriptor({ inputSchema: undefined }),
      descriptor({ inputSchema: ['nope'], serverId: 'srv-2' })
    ]);
    expect(specs[0].parameters).toEqual({ type: 'object', properties: {} });
    expect(specs[1].parameters).toEqual({ type: 'object', properties: {} });
    expect(normalizeArgumentSchema({ type: 'string' })).toMatchObject({ type: 'object' });
  });
});

describe('provider serialization', () => {
  const { specs } = buildNativeToolCatalog([descriptor()]);

  it('emits the OpenAI function shape', () => {
    expect(toOpenAITools(specs)).toEqual([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: '[Files] Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } }
        }
      }
    ]);
  });

  it('emits the Anthropic input_schema shape', () => {
    expect(toAnthropicTools(specs)).toEqual([
      {
        name: 'read_file',
        description: '[Files] Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } }
      }
    ]);
  });

  it('emits the OpenAI-compatible shape for Ollama', () => {
    expect(toOllamaTools(specs)).toEqual(toOpenAITools(specs));
  });
});

describe('OpenAIToolCallAccumulator', () => {
  it('concatenates argument fragments across streamed deltas', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push([{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"pa' } }]);
    acc.push([{ index: 0, function: { arguments: 'th":"a' } }]);
    acc.push([{ index: 0, function: { arguments: '.txt"}' } }]);
    expect(acc.drain()).toEqual([
      { id: 'call_a', name: 'read_file', argumentsText: '{"path":"a.txt"}' }
    ]);
  });

  it('keeps parallel tool calls separate by index', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push([
      { index: 0, id: 'a', function: { name: 'one', arguments: '{}' } },
      { index: 1, id: 'b', function: { name: 'two', arguments: '{"x"' } }
    ]);
    acc.push([{ index: 1, function: { arguments: ':1}' } }]);
    expect(acc.drain()).toEqual([
      { id: 'a', name: 'one', argumentsText: '{}' },
      { id: 'b', name: 'two', argumentsText: '{"x":1}' }
    ]);
  });

  it('accepts a server that omits index or sends arguments as an object', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push([{ id: 'a', function: { name: 'read_file', arguments: { path: 'a' } } }]);
    expect(acc.drain()).toEqual([{ id: 'a', name: 'read_file', argumentsText: '{"path":"a"}' }]);
  });

  it('drops a partial call that never received a function name', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push([{ index: 0, id: 'a', function: { arguments: '{"path":' } }]);
    expect(acc.drain()).toEqual([]);
  });

  it('ignores malformed deltas instead of throwing', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push(undefined);
    acc.push('not-an-array');
    acc.push([null, 42, { index: 0 }, { index: 0, function: 'nope' }]);
    expect(acc.drain()).toEqual([]);
  });

  it('caps the arguments buffer and the number of concurrent calls', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push([{ index: 0, id: 'a', function: { name: 'big', arguments: '' } }]);
    for (let i = 0; i < 40; i += 1) {
      acc.push([{ index: 0, function: { arguments: 'x'.repeat(2_000) } }]);
    }
    const [call] = acc.drain();
    expect(call.argumentsText).toHaveLength(MAX_NATIVE_ARGUMENT_CHARS);

    const slots = new OpenAIToolCallAccumulator();
    for (let i = 0; i < MAX_NATIVE_TOOL_CALL_SLOTS + 5; i += 1) {
      slots.push([{ index: i, id: `c${i}`, function: { name: 't', arguments: '{}' } }]);
    }
    expect(slots.drain()).toHaveLength(MAX_NATIVE_TOOL_CALL_SLOTS);
  });

  it('drains only once', () => {
    const acc = new OpenAIToolCallAccumulator();
    acc.push([{ index: 0, id: 'a', function: { name: 't', arguments: '{}' } }]);
    expect(acc.drain()).toHaveLength(1);
    expect(acc.drain()).toEqual([]);
  });
});

describe('AnthropicToolCallAccumulator', () => {
  it('assembles a tool_use block from start + input_json_delta events', () => {
    const acc = new AnthropicToolCallAccumulator();
    acc.push({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file' }
    });
    acc.push({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"path"' }
    });
    acc.push({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: ':"a"}' }
    });
    acc.push({ type: 'content_block_stop', index: 1 });
    expect(acc.drain()).toEqual([
      { id: 'toolu_1', name: 'read_file', argumentsText: '{"path":"a"}' }
    ]);
  });

  it('never turns a text block into a tool call', () => {
    const acc = new AnthropicToolCallAccumulator();
    acc.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    acc.push({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'hello' }
    });
    acc.push({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"a":1}' }
    });
    expect(acc.drain()).toEqual([]);
  });

  it('ignores malformed events', () => {
    const acc = new AnthropicToolCallAccumulator();
    acc.push(null);
    acc.push([1, 2]);
    acc.push({ type: 'content_block_start', index: 0, content_block: 'nope' });
    acc.push({ type: 'content_block_delta', index: 0, delta: null });
    expect(acc.drain()).toEqual([]);
  });
});

describe('OllamaToolCallAccumulator', () => {
  it('reads whole tool calls off the message and generates ids', () => {
    const acc = new OllamaToolCallAccumulator();
    acc.push({
      content: '',
      tool_calls: [{ function: { name: 'read_file', arguments: { p: 1 } } }]
    });
    acc.push({ tool_calls: [{ function: { name: 'other', arguments: '{"q":2}' } }] });
    expect(acc.drain()).toEqual([
      { id: 'ollama_call_1', name: 'read_file', argumentsText: '{"p":1}' },
      { id: 'ollama_call_2', name: 'other', argumentsText: '{"q":2}' }
    ]);
  });

  it('defaults absent arguments to an empty object and skips nameless calls', () => {
    const acc = new OllamaToolCallAccumulator();
    acc.push({ tool_calls: [{ function: { name: 'go' } }, { function: { arguments: {} } }] });
    expect(acc.drain()).toEqual([{ id: 'ollama_call_1', name: 'go', argumentsText: '{}' }]);
  });

  it('ignores a message with no tool_calls', () => {
    const acc = new OllamaToolCallAccumulator();
    acc.push({ content: 'hello' });
    acc.push(undefined);
    expect(acc.drain()).toEqual([]);
  });
});

describe('resolveNativeToolCalls', () => {
  const { bindings } = buildNativeToolCatalog([
    descriptor(),
    descriptor({ serverId: 'srv-2', name: 'write_file' })
  ]);

  it('resolves a well-formed call to its server and tool', () => {
    const resolved = resolveNativeToolCalls(
      [{ id: 'a', name: 'read_file', argumentsText: '{"path":"x"}' }],
      bindings,
      3
    );
    expect(resolved).toEqual([
      { ok: true, callId: 'a', serverId: 'srv-1', tool: 'read_file', arguments: { path: 'x' } }
    ]);
  });

  it('treats empty arguments as an empty object', () => {
    const [call] = resolveNativeToolCalls(
      [{ id: 'a', name: 'read_file', argumentsText: '   ' }],
      bindings,
      3
    );
    expect(call).toMatchObject({ ok: true, arguments: {} });
  });

  it('reports malformed argument JSON without throwing', () => {
    const [call] = resolveNativeToolCalls(
      [{ id: 'a', name: 'read_file', argumentsText: '{"path":' }],
      bindings,
      3
    );
    expect(call.ok).toBe(false);
    expect(call.ok === false && call.error).toMatch(/not valid JSON/i);
  });

  it('rejects a non-object arguments value', () => {
    const [call] = resolveNativeToolCalls(
      [{ id: 'a', name: 'read_file', argumentsText: '[1,2]' }],
      bindings,
      3
    );
    expect(call.ok === false && call.error).toMatch(/must be a JSON object/i);
  });

  it('rejects a tool name that was never advertised', () => {
    const [call] = resolveNativeToolCalls(
      [{ id: 'a', name: 'rm_rf', argumentsText: '{}' }],
      bindings,
      3
    );
    expect(call.ok).toBe(false);
    expect(call.ok === false && call.error).toMatch(/not in this run's tool catalog/i);
  });

  it('rejects a call with no name', () => {
    const [call] = resolveNativeToolCalls(
      [{ id: 'a', name: '  ', argumentsText: '{}' }],
      bindings,
      3
    );
    expect(call.ok === false && call.error).toMatch(/without a function name/i);
  });

  it('ignores a duplicate call id', () => {
    const resolved = resolveNativeToolCalls(
      [
        { id: 'dup', name: 'read_file', argumentsText: '{}' },
        { id: 'dup', name: 'write_file', argumentsText: '{}' }
      ],
      bindings,
      3
    );
    expect(resolved[0].ok).toBe(true);
    expect(resolved[1].ok).toBe(false);
    expect(resolved[1].ok === false && resolved[1].error).toMatch(/duplicate tool call id/i);
  });

  it('caps how many calls may execute in one round', () => {
    const resolved = resolveNativeToolCalls(
      [
        { id: '1', name: 'read_file', argumentsText: '{}' },
        { id: '2', name: 'read_file', argumentsText: '{}' },
        { id: '3', name: 'read_file', argumentsText: '{}' }
      ],
      bindings,
      2
    );
    expect(resolved.filter((c) => c.ok)).toHaveLength(2);
    expect(resolved[2].ok === false && resolved[2].error).toMatch(/may run per round/i);
  });

  it('bounds the total number of entries it returns', () => {
    const calls = Array.from({ length: 50 }, (_, i) => ({
      id: `c${i}`,
      name: 'read_file',
      argumentsText: '{}'
    }));
    expect(resolveNativeToolCalls(calls, bindings, 3).length).toBeLessThanOrEqual(6);
  });
});
