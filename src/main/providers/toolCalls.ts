import type { McpToolDescriptor } from '@shared/types';
import type { NativeToolCall, NativeToolSpec } from './types';

/**
 * Provider-neutral plumbing for native function calling (US-901).
 *
 * Every provider advertises tools and streams tool calls in its own shape, so this module
 * owns the translation in both directions:
 *   MCP descriptors -> one provider payload per family (OpenAI / Anthropic / Ollama);
 *   streamed provider deltas -> a `NativeToolCall` with the arguments still as RAW TEXT.
 *
 * Arguments are deliberately NOT parsed or trusted here. A model-emitted call is untrusted
 * input: it is resolved to a `serverId`/`tool` pair, then handed to the same
 * `validateToolArguments` + approval gate every other call goes through. There is no path
 * from this module to an MCP server.
 */

/** Providers constrain function names to `^[a-zA-Z0-9_-]{1,64}$`. */
export const MAX_NATIVE_TOOL_NAME_CHARS = 64;
/** Upper bound on how many tools are advertised natively in a single request. */
export const MAX_NATIVE_TOOLS = 96;
/** Upper bound on the description advertised per tool. */
export const MAX_NATIVE_TOOL_DESCRIPTION_CHARS = 1_024;
/** A streamed arguments buffer is capped so a runaway model cannot exhaust memory. */
export const MAX_NATIVE_ARGUMENT_CHARS = 32_000;
/** Concurrent tool-call slots tracked per response. */
export const MAX_NATIVE_TOOL_CALL_SLOTS = 16;

/** Which MCP server/tool pair a provider-safe function name maps back to. */
export interface NativeToolBinding {
  serverId: string;
  tool: string;
}

export interface NativeToolCatalog {
  specs: NativeToolSpec[];
  /** Provider-safe name -> the catalog entry it was generated from. */
  bindings: Map<string, NativeToolBinding>;
}

/** One model-emitted call after name resolution. `ok: false` never reaches the gate. */
export type ResolvedNativeCall =
  | {
      ok: true;
      callId: string;
      serverId: string;
      tool: string;
      arguments: Record<string, unknown>;
    }
  | { ok: false; callId: string; name: string; error: string };

function sanitizeName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^[-_]+/, '');
  return cleaned.slice(0, MAX_NATIVE_TOOL_NAME_CHARS) || 'tool';
}

/**
 * Providers reject a non-object argument schema, and a tool with no schema still needs a
 * placeholder, so anything that is not a plain object becomes an empty object schema.
 */
export function normalizeArgumentSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const value = schema as Record<string, unknown>;
  if (value.type !== 'object') return { ...value, type: 'object' };
  return value;
}

function describe(tool: McpToolDescriptor): string {
  const body = (tool.description ?? tool.title ?? '').trim();
  const prefix = tool.serverLabel ? `[${tool.serverLabel}] ` : '';
  return `${prefix}${body}`.slice(0, MAX_NATIVE_TOOL_DESCRIPTION_CHARS);
}

/**
 * Translate the run's MCP catalog into provider-safe function specs.
 *
 * Native APIs expose a single flat `name`, but a tool is only unique per server, so the
 * generated name is recorded in `bindings` and the original `serverId` is recovered from
 * there. The model never chooses the server: it can only name a function that was
 * advertised, and an unadvertised name resolves to an error rather than a server.
 */
export function buildNativeToolCatalog(tools: readonly McpToolDescriptor[]): NativeToolCatalog {
  const specs: NativeToolSpec[] = [];
  const bindings = new Map<string, NativeToolBinding>();
  const used = new Set<string>();

  for (const tool of tools) {
    if (specs.length >= MAX_NATIVE_TOOLS) break;
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) continue;
    const base = sanitizeName(tool.name.trim());
    let name = base;
    for (let attempt = 2; used.has(name); attempt += 1) {
      const suffix = `_${attempt}`;
      name = `${base.slice(0, MAX_NATIVE_TOOL_NAME_CHARS - suffix.length)}${suffix}`;
    }
    used.add(name);
    bindings.set(name, { serverId: tool.serverId, tool: tool.name });
    specs.push({
      name,
      description: describe(tool),
      parameters: normalizeArgumentSchema(tool.inputSchema)
    });
  }
  return { specs, bindings };
}

/** OpenAI, GitHub Models, LM Studio, Copilot and any OpenAI-compatible server. */
export function toOpenAITools(specs: readonly NativeToolSpec[]): unknown[] {
  return specs.map((spec) => ({
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description || undefined,
      parameters: normalizeArgumentSchema(spec.parameters)
    }
  }));
}

/** Anthropic Messages API: a flat list with `input_schema` instead of `parameters`. */
export function toAnthropicTools(specs: readonly NativeToolSpec[]): unknown[] {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description || undefined,
    input_schema: normalizeArgumentSchema(spec.parameters)
  }));
}

/** Ollama mirrors the OpenAI function shape on `/api/chat`. */
export function toOllamaTools(specs: readonly NativeToolSpec[]): unknown[] {
  return toOpenAITools(specs);
}

interface Slot {
  id: string;
  name: string;
  args: string;
  truncated: boolean;
}

abstract class Accumulator {
  protected readonly slots = new Map<number, Slot>();
  protected readonly order: number[] = [];

  protected slot(index: number): Slot | undefined {
    const existing = this.slots.get(index);
    if (existing) return existing;
    if (this.slots.size >= MAX_NATIVE_TOOL_CALL_SLOTS) return undefined;
    const created: Slot = { id: '', name: '', args: '', truncated: false };
    this.slots.set(index, created);
    this.order.push(index);
    return created;
  }

  protected appendArgs(slot: Slot, fragment: string): void {
    if (slot.truncated) return;
    const room = MAX_NATIVE_ARGUMENT_CHARS - slot.args.length;
    if (fragment.length > room) {
      slot.args += fragment.slice(0, Math.max(0, room));
      slot.truncated = true;
      return;
    }
    slot.args += fragment;
  }

  /**
   * Emit the completed calls. A slot with no function name is a partial call the stream
   * never finished; it is dropped here so the run loop never sees a nameless call.
   */
  drain(): NativeToolCall[] {
    const calls: NativeToolCall[] = [];
    this.order.forEach((index, position) => {
      const slot = this.slots.get(index);
      if (!slot || !slot.name) return;
      calls.push({
        id: slot.id || `call_${position}`,
        name: slot.name,
        argumentsText: slot.args
      });
    });
    this.slots.clear();
    this.order.length = 0;
    return calls;
  }
}

/**
 * OpenAI-family streaming. Tool calls arrive as `delta.tool_calls`, where `index` identifies
 * the call and `function.arguments` is a FRAGMENT that must be concatenated across chunks.
 * The same shape (with whole arguments) appears on a non-streamed `message.tool_calls`, so
 * both are fed through here.
 */
export class OpenAIToolCallAccumulator extends Accumulator {
  push(toolCalls: unknown): void {
    if (!Array.isArray(toolCalls)) return;
    toolCalls.forEach((entry, position) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
      const value = entry as Record<string, unknown>;
      const index = typeof value.index === 'number' ? value.index : position;
      const slot = this.slot(index);
      if (!slot) return;
      if (typeof value.id === 'string' && value.id) slot.id = value.id;
      const fn = value.function;
      if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return;
      const call = fn as Record<string, unknown>;
      if (typeof call.name === 'string' && call.name) slot.name = call.name;
      if (typeof call.arguments === 'string') this.appendArgs(slot, call.arguments);
      else if (call.arguments && typeof call.arguments === 'object') {
        // Some OpenAI-compatible servers send the object rather than a JSON string.
        this.appendArgs(slot, JSON.stringify(call.arguments));
      }
    });
  }
}

/**
 * Anthropic streaming. A tool call is a `tool_use` content block: `content_block_start`
 * carries the id and name, then each `content_block_delta` carries an `input_json_delta`
 * fragment of the arguments.
 */
export class AnthropicToolCallAccumulator extends Accumulator {
  push(event: unknown): void {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const value = event as Record<string, unknown>;
    const index = typeof value.index === 'number' ? value.index : 0;

    if (value.type === 'content_block_start') {
      const block = value.content_block;
      if (!block || typeof block !== 'object' || Array.isArray(block)) return;
      const tool = block as Record<string, unknown>;
      if (tool.type !== 'tool_use') return;
      const slot = this.slot(index);
      if (!slot) return;
      if (typeof tool.id === 'string') slot.id = tool.id;
      if (typeof tool.name === 'string') slot.name = tool.name;
      return;
    }

    if (value.type === 'content_block_delta') {
      const delta = value.delta;
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return;
      const fragment = delta as Record<string, unknown>;
      if (fragment.type !== 'input_json_delta') return;
      if (typeof fragment.partial_json !== 'string') return;
      // Only append to a slot opened by a tool_use block: a text block must never
      // become a tool call.
      const slot = this.slots.get(index);
      if (!slot) return;
      this.appendArgs(slot, fragment.partial_json);
    }
  }
}

/**
 * Ollama returns whole tool calls on `message.tool_calls` with `arguments` already decoded
 * into an object, and supplies no call id, so ids are generated per response.
 */
export class OllamaToolCallAccumulator extends Accumulator {
  private next = 0;

  push(message: unknown): void {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const toolCalls = (message as Record<string, unknown>).tool_calls;
    if (!Array.isArray(toolCalls)) return;
    for (const entry of toolCalls) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const fn = (entry as Record<string, unknown>).function;
      if (!fn || typeof fn !== 'object' || Array.isArray(fn)) continue;
      const call = fn as Record<string, unknown>;
      if (typeof call.name !== 'string' || !call.name) continue;
      const slot = this.slot(this.next);
      if (!slot) return;
      this.next += 1;
      slot.id = `ollama_call_${this.next}`;
      slot.name = call.name;
      if (typeof call.arguments === 'string') this.appendArgs(slot, call.arguments);
      else if (call.arguments && typeof call.arguments === 'object') {
        this.appendArgs(slot, JSON.stringify(call.arguments));
      } else this.appendArgs(slot, '{}');
    }
  }
}

/**
 * Resolve model-emitted calls against the advertised bindings.
 *
 * Every failure mode a model can produce is answered with a message rather than an
 * exception: malformed JSON, a partial call, a duplicate id, an unadvertised name, a
 * non-object arguments value, or more calls than the round budget allows. Only `ok: true`
 * entries continue to schema validation and the approval gate.
 */
export function resolveNativeToolCalls(
  calls: readonly NativeToolCall[],
  bindings: ReadonlyMap<string, NativeToolBinding>,
  maxCalls: number
): ResolvedNativeCall[] {
  const resolved: ResolvedNativeCall[] = [];
  const seenIds = new Set<string>();
  let executable = 0;

  for (const call of calls) {
    if (resolved.length >= maxCalls * 2) break;
    const callId = typeof call?.id === 'string' && call.id ? call.id : `call_${resolved.length}`;
    const name = typeof call?.name === 'string' ? call.name.trim() : '';

    if (seenIds.has(callId)) {
      resolved.push({
        ok: false,
        callId,
        name,
        error: `Duplicate tool call id "${callId}" was ignored. Nothing was executed.`
      });
      continue;
    }
    seenIds.add(callId);

    if (!name) {
      resolved.push({
        ok: false,
        callId,
        name,
        error: 'The tool call arrived without a function name and was discarded.'
      });
      continue;
    }

    const binding = bindings.get(name);
    if (!binding) {
      resolved.push({
        ok: false,
        callId,
        name,
        error: `Tool "${name}" is not in this run's tool catalog. Nothing was executed.`
      });
      continue;
    }

    if (executable >= maxCalls) {
      resolved.push({
        ok: false,
        callId,
        name,
        error: `Only ${maxCalls} tool call(s) may run per round; this one was not executed.`
      });
      continue;
    }

    const text = (call.argumentsText ?? '').trim();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        resolved.push({
          ok: false,
          callId,
          name,
          error: `The arguments for "${name}" were not valid JSON, so the call was cut off or malformed. Nothing was executed.`
        });
        continue;
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      resolved.push({
        ok: false,
        callId,
        name,
        error: `The arguments for "${name}" must be a JSON object. Nothing was executed.`
      });
      continue;
    }

    executable += 1;
    resolved.push({
      ok: true,
      callId,
      serverId: binding.serverId,
      tool: binding.tool,
      arguments: parsed as Record<string, unknown>
    });
  }

  return resolved;
}
