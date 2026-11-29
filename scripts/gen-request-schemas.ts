/**
 * Generates the request schemas of the partner API from openapi/partner-api.v1.yaml and copies
 * them, with the validator, to bridge-auth and the core services.
 *
 *   node scripts/gen-request-schemas.ts           write openapi/partner-request-schemas.ts and the copies
 *   node scripts/gen-request-schemas.ts --check   fail when any of them is out of date
 *
 * Copy targets (relative to the predyx folder) are listed below; a missing target folder is
 * reported, not created.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const sdk = resolve(here, '..');
const predyx = resolve(sdk, '..');
const check = process.argv.includes('--check');

/** Where each copy goes: the folder that gets partner-request-schemas.ts and partner-request-validator.ts. */
const TARGETS = [
  'bridge-auth/src',
  'wt/partner-ledger/src/partner',
  'wt/partner-event-service/src/partner',
  'wt/partner-prediction-service/src/partner',
  'wt/partner-price-service/src/partner',
  'wt/partner-resolution-service/src/partner',
];

const ALLOWED = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'pattern', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'format',
]);
const IGNORED = new Set(['description', 'default', 'example', 'examples', 'title', 'deprecated']);
const FORMATS = new Set(['uuid', 'date-time', 'uri']);

type Json = Record<string, unknown>;
const doc = parse(readFileSync(resolve(sdk, 'openapi/partner-api.v1.yaml'), 'utf8')) as Json;
const components = doc.components as { schemas: Json; parameters: Json };

function deref(node: Json, seen: string[] = []): Json {
  if (typeof node.$ref !== 'string') return node;
  const ref = node.$ref;
  if (seen.includes(ref)) throw new Error(`recursive $ref ${ref}`);
  const m = /^#\/components\/(schemas|parameters)\/(.+)$/.exec(ref);
  if (!m) throw new Error(`unsupported $ref ${ref}`);
  const target = (components as Record<string, Json>)[m[1]!]![m[2]!] as Json | undefined;
  if (!target) throw new Error(`missing ${ref}`);
  const { $ref: _r, ...siblings } = node;
  return { ...deref(target, [...seen, ref]), ...siblings };
}

function schemaOf(node: unknown, where: string): Json {
  const s = deref(node as Json);
  const out: Json = {};
  for (const [k, v] of Object.entries(s)) {
    if (IGNORED.has(k)) continue;
    if (!ALLOWED.has(k)) throw new Error(`${where}: keyword "${k}" is not supported by the request validator`);
    if (k === 'format') {
      if (!FORMATS.has(String(v))) throw new Error(`${where}: format "${v}" is not supported`);
      out[k] = v;
    } else if (k === 'properties') {
      out[k] = Object.fromEntries(Object.entries(v as Json).map(([p, sub]) => [p, schemaOf(sub, `${where}.${p}`)]));
    } else if (k === 'items') {
      out[k] = schemaOf(v, `${where}[]`);
    } else if (k === 'additionalProperties') {
      if (v !== false && v !== true) throw new Error(`${where}: additionalProperties must be true or false`);
      out[k] = v;
    } else {
      out[k] = v;
    }
  }
  if (out.type === 'object' && out.additionalProperties !== false) {
    throw new Error(`${where}: request objects must say additionalProperties: false`);
  }
  return out;
}

/**
 * Response schemas (2xx): looser than requests. allOf / oneOf / anyOf / const are kept,
 * discriminators are dropped (oneOf decides), unknown formats are dropped, and objects may carry
 * extra fields (adding a field never breaks a partner).
 */
const RESPONSE_ALLOWED = new Set([...ALLOWED, 'allOf', 'oneOf', 'anyOf', 'const']);
const RESPONSE_IGNORED = new Set([...IGNORED, 'discriminator', 'readOnly', 'writeOnly', 'nullable']);
function responseSchemaOf(node: unknown, where: string): Json {
  const s = deref(node as Json);
  const out: Json = {};
  for (const [k, v] of Object.entries(s)) {
    if (RESPONSE_IGNORED.has(k)) continue;
    if (!RESPONSE_ALLOWED.has(k)) throw new Error(`${where}: keyword "${k}" is not supported by the response check`);
    if (k === 'format') {
      if (FORMATS.has(String(v))) out[k] = v;
    } else if (k === 'properties') {
      out[k] = Object.fromEntries(Object.entries(v as Json).map(([p, sub]) => [p, responseSchemaOf(sub, `${where}.${p}`)]));
    } else if (k === 'items') {
      out[k] = responseSchemaOf(v, `${where}[]`);
    } else if (k === 'additionalProperties') {
      // a map schema ({ $ref }) means "any key": the check only cares about false
      if (v === false) out[k] = false;
    } else if (k === 'allOf' || k === 'oneOf' || k === 'anyOf') {
      out[k] = (v as unknown[]).map((sub, i) => responseSchemaOf(sub, `${where}.${k}[${i}]`));
    } else {
      out[k] = v;
    }
  }
  return out;
}

const responses: Record<string, Record<string, Json | null>> = {};
const operations: Json[] = [];
for (const [path, item] of Object.entries(doc.paths as Json)) {
  const pathItem = item as Json;
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const op = pathItem[method] as Json | undefined;
    if (!op) continue;
    const where = `${method.toUpperCase()} ${path}`;
    const params = [...((pathItem.parameters as Json[]) ?? []), ...((op.parameters as Json[]) ?? [])].map((p) => deref(p));
    const pathParams: Json = {};
    const query: Json = {};
    for (const p of params) {
      if (p.in === 'path') pathParams[p.name as string] = schemaOf(p.schema, `${where} path ${p.name}`);
      else if (p.in === 'query') query[p.name as string] = { schema: schemaOf(p.schema, `${where} query ${p.name}`), required: p.required === true };
      else if (p.in !== 'header') throw new Error(`${where}: parameter in ${p.in} is not supported`);
    }
    for (const m of path.matchAll(/\{([^}]+)\}/g)) {
      if (!pathParams[m[1]!]) throw new Error(`${where}: path parameter ${m[1]} has no schema`);
    }
    const rb = op.requestBody as Json | undefined;
    let body: Json | null = null;
    if (rb) {
      const content = rb.content as Json;
      const json = content?.['application/json'] as Json | undefined;
      if (!json || Object.keys(content).length !== 1) throw new Error(`${where}: only application/json request bodies are supported`);
      body = schemaOf(json.schema, `${where} body`);
    }
    operations.push({ method: method.toUpperCase(), path, pathParams, query, body, bodyRequired: rb?.required === true });
    const ok: Record<string, Json | null> = {};
    for (const [code, resp] of Object.entries((op.responses as Json) ?? {})) {
      if (!/^2\d\d$/.test(code)) continue;
      const r = deref(resp as Json);
      const json = (r.content as Json | undefined)?.['application/json'] as Json | undefined;
      ok[code] = json?.schema ? responseSchemaOf(json.schema, `${where} ${code}`) : null;
    }
    responses[`${method.toUpperCase()} ${path}`] = ok;
  }
}

const header = (what: string) =>
  `// Generated by partner-sdk/scripts/gen-request-schemas.ts from openapi/partner-api.v1.yaml${what}. Do not edit.\n`;
const schemasSource = (importPath: string) =>
  header('') +
  `import type { RequestOperation } from '${importPath}';\n\n` +
  `export const PARTNER_API_VERSION = ${JSON.stringify(String((doc.info as Json)?.version ?? ''))};\n\n` +
  `export const PARTNER_REQUEST_OPERATIONS: readonly RequestOperation[] = ${JSON.stringify(operations, null, 2)};\n`;
// LF everywhere: a Windows checkout (core.autocrlf) gives CRLF, the copies are compared as LF.
const validatorSource = readFileSync(resolve(sdk, 'openapi/partner-request-validator.ts'), 'utf8').replace(/\r\n/g, '\n');

const files: Array<{ file: string; content: string }> = [
  { file: resolve(sdk, 'openapi/partner-request-schemas.ts'), content: schemasSource('./partner-request-validator.ts') },
  {
    // SDK only: the partner e2e and SDK users check answers with it (validateResponses).
    file: resolve(sdk, 'openapi/partner-response-schemas.ts'),
    content:
      header('') +
      `import type { RequestSchema } from './partner-request-validator.ts';\n\n` +
      `/** "METHOD /v1/path" -> 2xx status -> body schema (null: no body). */\n` +
      `export const PARTNER_RESPONSE_SCHEMAS: Readonly<Record<string, Readonly<Record<string, RequestSchema | null>>>> = ${JSON.stringify(responses, null, 2)};\n`,
  },
];
const missing: string[] = [];
for (const t of TARGETS) {
  const dir = resolve(predyx, t);
  if (!existsSync(dir)) {
    missing.push(t);
    continue;
  }
  // bridge-auth runs with Node type stripping (imports name the .ts file); the services use tsc.
  const importPath = t.startsWith('bridge-auth') ? './partner-request-validator.ts' : './partner-request-validator';
  files.push({ file: resolve(dir, 'partner-request-schemas.ts'), content: schemasSource(importPath) });
  files.push({ file: resolve(dir, 'partner-request-validator.ts'), content: header(' (copy of openapi/partner-request-validator.ts)') + validatorSource });
}

const norm = (s: string) => s.replace(/\r\n/g, '\n');
let stale = 0;
for (const f of files) {
  const current = existsSync(f.file) ? norm(readFileSync(f.file, 'utf8')) : null;
  if (current === f.content) continue;
  if (check) {
    stale++;
    console.error(`out of date: ${f.file}`);
  } else {
    writeFileSync(f.file, f.content);
    console.log(`wrote ${f.file}`);
  }
}
for (const m of missing) console.warn(`target folder not found (skipped): ${m}`);
console.log(`${operations.length} operations${check ? (stale ? `, ${stale} file(s) out of date` : ', all copies up to date') : ''}`);
if (check && stale) process.exit(1);
