/**
 * Validates a partner API request (path, query, body) against the schemas generated from
 * openapi/partner-api.v1.yaml (partner-request-schemas.ts). No dependencies and no imports, so the
 * same file runs in bridge-auth (Node type stripping) and in the NestJS services.
 *
 * Canonical copy: partner-sdk/openapi/partner-request-validator.ts. `npm run schemas` in partner-sdk
 * copies it, with the schemas, into bridge-auth/src and each service's src/partner; do not edit the
 * copies.
 */

export interface RequestSchema {
  type?: string | string[];
  properties?: Record<string, RequestSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: RequestSchema;
  enum?: unknown[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minProperties?: number;
  format?: 'uuid' | 'date-time' | 'uri';
  /** Response schemas only (the request generator refuses these keywords). */
  const?: unknown;
  allOf?: RequestSchema[];
  anyOf?: RequestSchema[];
  oneOf?: RequestSchema[];
}

export interface RequestOperation {
  method: string;
  /** OpenAPI path template, e.g. /v1/users/{externalUserId}/allocate */
  path: string;
  pathParams: Record<string, RequestSchema>;
  query: Record<string, { schema: RequestSchema; required: boolean }>;
  /** null: the operation takes no body (an empty JSON object is still accepted). */
  body: RequestSchema | null;
  bodyRequired: boolean;
}

export interface SchemaProblem {
  in: 'body' | 'query' | 'path' | 'response';
  /** JSON pointer inside the body, or the parameter name. */
  path: string;
  rule: string;
}

export interface InvalidRequestAnswer {
  error: 'invalid_request';
  message: string;
  details: SchemaProblem[];
}

const MAX_PROBLEMS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/i;
/** Names echoed in messages: anything else is reported without its name. */
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

interface CompiledOperation {
  op: RequestOperation;
  regex: RegExp;
  names: string[];
  literalSegments: number;
}

const compiledCache = new WeakMap<readonly RequestOperation[], CompiledOperation[]>();

function compile(ops: readonly RequestOperation[]): CompiledOperation[] {
  const cached = compiledCache.get(ops);
  if (cached) return cached;
  const list = ops.map((op) => {
    const names: string[] = [];
    let literal = 0;
    const source = op.path
      .split('/')
      .map((seg) => {
        const m = /^\{([A-Za-z0-9_]+)\}$/.exec(seg);
        if (m) {
          names.push(m[1]!);
          return '([^/]+)';
        }
        if (seg) literal++;
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    return { op, regex: new RegExp(`^${source}$`), names, literalSegments: literal };
  });
  // A literal segment wins over a parameter (/v1/users/batch before /v1/users/{externalUserId}).
  list.sort((a, b) => b.literalSegments - a.literalSegments);
  compiledCache.set(ops, list);
  return list;
}

/** The operation for this method and /v1 path (no query), with its raw (still encoded) path values. */
export function findOperation(
  ops: readonly RequestOperation[],
  method: string,
  v1Path: string,
): { op: RequestOperation; params: Record<string, string> } | null {
  const m = method.toUpperCase();
  for (const c of compile(ops)) {
    if (c.op.method !== m) continue;
    const hit = c.regex.exec(v1Path);
    if (!hit) continue;
    const params: Record<string, string> = {};
    c.names.forEach((n, i) => (params[n] = hit[i + 1]!));
    return { op: c.op, params };
  }
  return null;
}

/**
 * All problems of one request (at most 20). `body` is the parsed JSON body, or undefined when
 * the request had none; pass `checkBody: false` where the body is not available (the bridge).
 */
export function validatePartnerRequest(
  op: RequestOperation,
  rawParams: Record<string, string>,
  rawQuery: string,
  body: unknown,
  options: { checkBody?: boolean } = {},
): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const add = (p: SchemaProblem) => {
    if (problems.length < MAX_PROBLEMS) problems.push(p);
  };

  for (const [name, schema] of Object.entries(op.pathParams)) {
    let value: string;
    try {
      value = decodeURIComponent(rawParams[name] ?? '');
    } catch {
      add({ in: 'path', path: name, rule: 'bad_encoding' });
      continue;
    }
    checkValue(schema, value, 'path', name, add, true);
  }

  const seen = new Set<string>();
  const query = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (query) {
    for (const part of query.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      let name: string;
      let value: string;
      try {
        name = decodeURIComponent((eq < 0 ? part : part.slice(0, eq)).replace(/\+/g, ' '));
        value = decodeURIComponent((eq < 0 ? '' : part.slice(eq + 1)).replace(/\+/g, ' '));
      } catch {
        add({ in: 'query', path: '?', rule: 'bad_encoding' });
        continue;
      }
      const spec = Object.prototype.hasOwnProperty.call(op.query, name) ? op.query[name] : undefined;
      const label = SAFE_NAME.test(name) ? name : '?';
      if (!spec) {
        add({ in: 'query', path: label, rule: 'unknown_parameter' });
        continue;
      }
      if (seen.has(name)) {
        add({ in: 'query', path: label, rule: 'repeated_parameter' });
        continue;
      }
      seen.add(name);
      checkValue(spec.schema, value, 'query', name, add, true);
    }
  }
  for (const [name, spec] of Object.entries(op.query)) {
    if (spec.required && !seen.has(name)) add({ in: 'query', path: name, rule: 'required' });
  }

  if (options.checkBody !== false) {
    if (body === undefined) {
      if (op.bodyRequired) add({ in: 'body', path: '', rule: 'required' });
    } else if (op.body === null) {
      if (!isPlainObject(body)) add({ in: 'body', path: '', rule: 'type' });
      else for (const k of Object.keys(body)) add({ in: 'body', path: pointer('', k), rule: 'unknown_field' });
    } else {
      checkValue(op.body, body, 'body', '', add, false);
    }
  }
  return problems;
}

/** The 400 answer for a list of problems (never echoes submitted values). */
export function invalidRequestAnswer(problems: SchemaProblem[]): InvalidRequestAnswer {
  return { error: 'invalid_request', message: describe(problems[0]!), details: problems.slice(0, MAX_PROBLEMS) };
}

function describe(p: SchemaProblem): string {
  const where = p.in === 'body' ? (p.path ? `field ${p.path.slice(1).replace(/\//g, '.')}` : 'body') : `${p.in} parameter ${p.path}`;
  switch (p.rule) {
    case 'unknown_field':
      return `Unknown field: ${p.path.slice(1).replace(/\//g, '.')}`;
    case 'unknown_parameter':
      return `Unknown query parameter: ${p.path}`;
    case 'repeated_parameter':
      return `Query parameter given more than once: ${p.path}`;
    case 'required':
      return p.in === 'body' && !p.path ? 'A JSON body is required' : `Missing ${where}`;
    case 'invalid_json':
      return 'The body is not valid JSON';
    default:
      return `Invalid ${where} (${p.rule})`;
  }
}

/** Problems of one value against one schema (for oneOf / anyOf: does a variant match?). */
function problemsOf(schema: RequestSchema, value: unknown, where: SchemaProblem['in'], path: string): SchemaProblem[] {
  const list: SchemaProblem[] = [];
  checkValue(schema, value, where, path, (p) => list.push(p), false);
  return list;
}

/**
 * Problems of a response body against its schema (at most 20). Extra fields are allowed unless
 * the schema says additionalProperties: false: adding a field is not a breaking change.
 */
export function validatePartnerResponse(schema: RequestSchema, body: unknown): SchemaProblem[] {
  const list: SchemaProblem[] = [];
  checkValue(schema, body, 'response', '', (p) => {
    if (list.length < MAX_PROBLEMS) list.push(p);
  }, false);
  return list;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function pointer(base: string, key: string | number): string {
  return `${base}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

/** Query and path values are strings: integer, number and boolean are read from their text. */
function fromText(schema: RequestSchema, text: string): unknown {
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('string') || types.length === 0) return text;
  if ((types.includes('integer') || types.includes('number')) && /^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (types.includes('boolean') && (text === 'true' || text === 'false')) return text === 'true';
  return text;
}

function checkValue(
  schema: RequestSchema,
  raw: unknown,
  where: SchemaProblem['in'],
  path: string,
  add: (p: SchemaProblem) => void,
  textual: boolean,
): void {
  const value = textual && typeof raw === 'string' ? fromText(schema, raw) : raw;
  const label = where === 'body' || where === 'response' ? path : SAFE_NAME.test(path) ? path : '?';
  const fail = (rule: string) => add({ in: where, path: label, rule });

  for (const sub of schema.allOf ?? []) checkValue(sub, value, where, path, add, false);
  const variants = schema.oneOf ?? schema.anyOf;
  if (variants && !variants.some((v) => problemsOf(v, value, where, path).length === 0)) fail('one_of');
  if (schema.const !== undefined && value !== schema.const) return fail('const');
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const ok = types.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) return fail('type');
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) return fail('enum');

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail('min_length');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail('max_length');
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) fail('pattern');
    if (schema.format === 'uuid' && !UUID.test(value)) fail('format');
    if (schema.format === 'date-time' && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) fail('format');
    if (schema.format === 'uri') {
      try {
        new URL(value);
      } catch {
        fail('format');
      }
    }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return fail('type');
    if (schema.minimum !== undefined && value < schema.minimum) fail('minimum');
    if (schema.maximum !== undefined && value > schema.maximum) fail('maximum');
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) fail('minimum');
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) fail('maximum');
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail('min_items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail('max_items');
    if (schema.items) value.forEach((item, i) => checkValue(schema.items!, item, where, pointer(path, i), add, false));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) fail('min_properties');
    for (const r of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, r)) add({ in: where, path: pointer(path, r), rule: 'required' });
    }
    const props = schema.properties ?? {};
    for (const k of keys) {
      const sub = Object.prototype.hasOwnProperty.call(props, k) ? props[k] : undefined;
      if (sub) checkValue(sub, value[k], where, pointer(path, k), add, false);
      else if (schema.additionalProperties === false) {
        add({ in: where, path: SAFE_NAME.test(k) ? pointer(path, k) : pointer(path, '?'), rule: 'unknown_field' });
      }
    }
  }
}
