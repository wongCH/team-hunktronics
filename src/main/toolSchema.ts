/**
 * Enforcement of the `inputSchema` an MCP server advertises for a tool (US-1403).
 *
 * Two independent threats shape this file:
 *
 * 1. The MODEL supplies the arguments. Feeding unchecked arguments to a side-effecting tool
 *    lets a hallucinated or injected call reach a real system, so arguments are checked
 *    against the advertised contract before anything executes.
 * 2. The SERVER supplies the schema. It is untrusted too, so validation walks it with a
 *    hard depth bound, a hard node bound, and no regular-expression compilation — a hostile
 *    schema must not be able to hang or exhaust the process that is validating against it.
 *
 * This is a deliberate subset of JSON Schema: the keywords a real MCP tool actually uses.
 * Unknown keywords are ignored (they cannot be enforced honestly), but every keyword that
 * IS understood is enforced. Validation never mutates the arguments.
 */

/** Deepest schema/value nesting inspected. Anything deeper is accepted without inspection. */
export const MAX_SCHEMA_DEPTH = 8;
/** Largest serialized argument payload accepted, in characters. */
export const MAX_TOOL_ARGUMENT_CHARS = 100_000;
/** Errors reported before validation stops. Keeps the feedback message bounded. */
const MAX_ERRORS = 10;

export type ToolArgumentValidation = { ok: true } | { ok: false; errors: string[] };

type Schema = Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** JSON Schema `type` check for the primitive names MCP tools actually advertise. */
function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      // An unrecognised type name cannot be enforced honestly, so it is not enforced.
      return true;
  }
}

function typeNames(schema: Schema): string[] {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string');
  return [];
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

class Validator {
  readonly errors: string[] = [];

  private full(): boolean {
    return this.errors.length >= MAX_ERRORS;
  }

  private add(path: string, message: string): void {
    if (this.full()) return;
    this.errors.push(`${path || 'arguments'}: ${message}`);
  }

  check(schema: unknown, value: unknown, path: string, depth: number): void {
    if (this.full() || depth > MAX_SCHEMA_DEPTH || !isPlainObject(schema)) return;

    const types = typeNames(schema);
    if (types.length && !types.some((type) => matchesType(value, type))) {
      this.add(path, `expected ${types.join(' or ')} but received ${describe(value)}`);
      return; // every further keyword assumes the type matched
    }

    if (Array.isArray(schema.enum) && schema.enum.length) {
      const serialized = schema.enum.map((option) => JSON.stringify(option));
      if (!serialized.includes(JSON.stringify(value))) {
        this.add(path, `must be one of ${serialized.slice(0, 12).join(', ')}`);
        return;
      }
    }
    if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) {
      this.add(path, `must equal ${JSON.stringify(schema.const)}`);
      return;
    }

    if (typeof value === 'string') this.checkString(schema, value, path);
    else if (typeof value === 'number') this.checkNumber(schema, value, path);
    else if (Array.isArray(value)) this.checkArray(schema, value, path, depth);
    else if (isPlainObject(value)) this.checkObject(schema, value, path, depth);
  }

  private checkString(schema: Schema, value: string, path: string): void {
    // `pattern` is deliberately NOT compiled: it is a server-supplied regular expression and
    // running it against model-supplied text is a catastrophic-backtracking hazard.
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      this.add(path, `must be at least ${schema.minLength} character(s)`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      this.add(path, `must be at most ${schema.maxLength} character(s)`);
    }
  }

  private checkNumber(schema: Schema, value: number, path: string): void {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      this.add(path, `must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      this.add(path, `must be <= ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      this.add(path, `must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      this.add(path, `must be < ${schema.exclusiveMaximum}`);
    }
  }

  private checkArray(schema: Schema, value: unknown[], path: string, depth: number): void {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      this.add(path, `must have at least ${schema.minItems} item(s)`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      this.add(path, `must have at most ${schema.maxItems} item(s)`);
    }
    if (!isPlainObject(schema.items)) return;
    for (let index = 0; index < value.length && !this.full(); index += 1) {
      this.check(schema.items, value[index], `${path}[${index}]`, depth + 1);
    }
  }

  private checkObject(
    schema: Schema,
    value: Record<string, unknown>,
    path: string,
    depth: number
  ): void {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key !== 'string') continue;
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
          this.add(path, `missing required property "${key}"`);
        }
      }
    }
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(properties));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) this.add(path, `unexpected property "${key}"`);
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      if (this.full()) return;
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      this.check(child, value[key], path ? `${path}.${key}` : key, depth + 1);
    }
  }
}

/**
 * Validate model-supplied arguments against a tool's advertised input schema.
 *
 * A missing or unusable schema is NOT a failure: the server simply did not describe its
 * contract, and inventing one would block legitimate tools. The approval gate, not this
 * function, is what keeps an undescribed side-effecting tool from running unattended.
 */
export function validateToolArguments(
  schema: unknown,
  args: Record<string, unknown>
): ToolArgumentValidation {
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? {});
  } catch {
    return { ok: false, errors: ['arguments: must be serializable JSON'] };
  }
  if (serialized.length > MAX_TOOL_ARGUMENT_CHARS) {
    return {
      ok: false,
      errors: [`arguments: must be at most ${MAX_TOOL_ARGUMENT_CHARS} characters when serialized`]
    };
  }
  if (!isPlainObject(schema)) return { ok: true };

  const validator = new Validator();
  validator.check(schema, args ?? {}, '', 0);
  return validator.errors.length ? { ok: false, errors: validator.errors } : { ok: true };
}
