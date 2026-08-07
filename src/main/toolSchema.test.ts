import { describe, expect, it } from 'vitest';
import {
  MAX_SCHEMA_DEPTH,
  MAX_TOOL_ARGUMENT_CHARS,
  validateToolArguments
} from './toolSchema';

/**
 * US-1403. Arguments come from the model and the schema comes from the server, so both
 * sides are untrusted: the contract is enforced against the arguments, and enforcing it
 * must stay bounded no matter what the server advertises.
 */
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  properties: {
    path: { type: 'string', minLength: 1, maxLength: 200 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
    mode: { enum: ['read', 'summary'] },
    tags: { type: 'array', maxItems: 3, items: { type: 'string' } }
  }
};

describe('validateToolArguments', () => {
  it('accepts arguments that satisfy the advertised contract', () => {
    expect(
      validateToolArguments(schema, { path: '/me/messages', limit: 10, mode: 'read', tags: ['a'] })
    ).toEqual({ ok: true });
  });

  it.each([
    ['a missing required property', { limit: 1 }, /missing required property "path"/],
    ['a wrong type', { path: 42 }, /expected string but received number/],
    ['a non-integer where an integer is required', { path: '/x', limit: 1.5 }, /expected integer/],
    ['a value below the minimum', { path: '/x', limit: 0 }, /must be >= 1/],
    ['a value above the maximum', { path: '/x', limit: 500 }, /must be <= 50/],
    ['an empty string where content is required', { path: '' }, /at least 1 character/],
    ['a value outside the enum', { path: '/x', mode: 'delete' }, /must be one of/],
    ['too many array items', { path: '/x', tags: ['a', 'b', 'c', 'd'] }, /at most 3 item/],
    ['a wrongly typed array item', { path: '/x', tags: [1] }, /tags\[0\]: expected string/],
    ['an unexpected property', { path: '/x', shell: 'rm -rf /' }, /unexpected property "shell"/]
  ])('rejects %s', (_label, args, message) => {
    const result = validateToolArguments(schema, args as Record<string, unknown>);
    expect(result.ok).toBe(false);
    expect((result as { errors: string[] }).errors.join('; ')).toMatch(message as RegExp);
  });

  it('rejects an oversized payload before inspecting it', () => {
    const result = validateToolArguments(schema, {
      path: 'x'.repeat(MAX_TOOL_ARGUMENT_CHARS + 1)
    });

    expect(result).toEqual({
      ok: false,
      errors: [
        `arguments: must be at most ${MAX_TOOL_ARGUMENT_CHARS} characters when serialized`
      ]
    });
  });

  it('rejects malformed arguments that cannot be serialized', () => {
    const circular: Record<string, unknown> = { path: '/x' };
    circular.self = circular;

    expect(validateToolArguments(schema, circular)).toEqual({
      ok: false,
      errors: ['arguments: must be serializable JSON']
    });
  });

  it('stops inspecting past the depth bound instead of recursing without limit', () => {
    // A hostile server can nest a schema arbitrarily; validation must terminate anyway.
    const deepSchema = (depth: number): Record<string, unknown> =>
      depth === 0
        ? { type: 'string' }
        : { type: 'object', properties: { next: deepSchema(depth - 1) } };
    const deepValue = (depth: number): Record<string, unknown> =>
      depth === 0 ? { leaf: 123 } : { next: deepValue(depth - 1) };

    // Shallower than the bound, the type mismatch at the leaf is caught.
    const shallow = validateToolArguments(deepSchema(3), deepValue(3));
    expect(shallow.ok).toBe(false);

    // Deeper than the bound, inspection stops rather than walking 2,000 levels.
    const started = Date.now();
    expect(validateToolArguments(deepSchema(2_000), deepValue(2_000))).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(MAX_SCHEMA_DEPTH).toBeLessThan(2_000);
  });

  it('never compiles a server-supplied regular expression', () => {
    // A compiled `pattern` would be a catastrophic-backtracking hazard, so it is ignored.
    const started = Date.now();
    const result = validateToolArguments(
      { type: 'object', properties: { path: { type: 'string', pattern: '^(a+)+$' } } },
      { path: `${'a'.repeat(40)}!` }
    );

    expect(result).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('bounds the number of reported errors', () => {
    const wide = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [`f${index}`, { type: 'string' }])
      )
    };
    const args = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`f${index}`, index]));

    const result = validateToolArguments(wide, args);
    expect(result.ok).toBe(false);
    expect((result as { errors: string[] }).errors).toHaveLength(10);
  });

  it('accepts anything when the server described no usable contract', () => {
    // Inventing a contract would block legitimate tools; the approval gate covers this case.
    for (const undescribed of [undefined, null, 'schema', [], 42]) {
      expect(validateToolArguments(undescribed, { anything: true })).toEqual({ ok: true });
    }
  });

  it('ignores keywords it cannot enforce honestly rather than failing open on ones it can', () => {
    const mixed = {
      type: 'object',
      properties: { id: { type: 'wat' }, kind: { const: 'file' } }
    };

    expect(validateToolArguments(mixed, { id: { any: 'shape' }, kind: 'file' })).toEqual({
      ok: true
    });
    expect(validateToolArguments(mixed, { kind: 'directory' }).ok).toBe(false);
  });
});
