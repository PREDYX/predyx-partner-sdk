/**
 * Breaking-change check for the partner API document: compares openapi/partner-api.v1.yaml with
 * the same file at a git ref and fails on anything that can break a partner integration.
 *
 *   node scripts/openapi-diff.ts [--base <git ref>] [--allow-breaking]
 *     --base             default: origin/master (falls back to master)
 *     --allow-breaking   report, but exit 0 (an intended, announced break; or OPENAPI_ALLOW_BREAKING=1)
 *
 * Breaking (for a partner that already integrates):
 *   - an operation or a 2xx status removed
 *   - request: a new required body field or query parameter, a field or parameter removed, an
 *     enum value removed, a type narrowed, a limit tightened (maxLength / maximum / maxItems
 *     smaller, minLength / minimum / minItems larger), a pattern changed, a body made required
 *   - response (2xx): a field removed, a required field made optional, a type changed, an enum
 *     value added (a partner switching over the values may not handle it: reported as a warning)
 * Not breaking: new operations, new optional request fields, new response fields, looser limits.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

type Json = Record<string, unknown>;
export interface Finding {
  level: 'breaking' | 'warning';
  where: string;
  what: string;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

function makeResolver(doc: Json) {
  const components = (doc.components ?? {}) as Record<string, Json>;
  const deref = (node: unknown, seen: string[] = []): Json => {
    const n = (node ?? {}) as Json;
    if (typeof n.$ref !== 'string') return n;
    if (seen.includes(n.$ref)) return {};
    const m = /^#\/components\/([^/]+)\/(.+)$/.exec(n.$ref);
    const target = m ? (components[m[1]!]?.[m[2]!] as Json | undefined) : undefined;
    const { $ref: _r, ...siblings } = n;
    return { ...deref(target, [...seen, n.$ref]), ...siblings };
  };
  /** Schema with $refs resolved and allOf merged into one object (properties and required united). */
  const norm = (node: unknown, depth = 0): Json => {
    const s = deref(node);
    if (depth > 30) return s;
    if (Array.isArray(s.allOf)) {
      const { allOf, ...rest } = s;
      const parts = [rest, ...(allOf as unknown[]).map((p) => norm(p, depth + 1))];
      const merged: Json = {};
      const props: Json = {};
      const required = new Set<string>();
      for (const p of parts) {
        for (const [k, v] of Object.entries(p)) if (k !== 'properties' && k !== 'required') merged[k] = v;
        Object.assign(props, (p.properties as Json) ?? {});
        for (const r of (p.required as string[]) ?? []) required.add(r);
      }
      if (Object.keys(props).length) merged.properties = props;
      if (required.size) merged.required = [...required];
      return merged;
    }
    return s;
  };
  return { deref, norm };
}

const types = (s: Json): string[] => (s.type === undefined ? [] : Array.isArray(s.type) ? (s.type as string[]) : [s.type as string]);

export function diffDocuments(base: Json, head: Json): Finding[] {
  const b = makeResolver(base);
  const h = makeResolver(head);
  const out: Finding[] = [];
  const add = (level: Finding['level'], where: string, what: string) => out.push({ level, where, what });

  /** Request side: what the partner sends must stay accepted. */
  const requestSchema = (bs: unknown, hs: unknown, where: string, depth = 0) => {
    if (depth > 20) return;
    const x = b.norm(bs);
    const y = h.norm(hs);
    const tx = types(x);
    const ty = types(y);
    if (tx.length && ty.length && tx.some((t) => !ty.includes(t) && !(t === 'integer' && ty.includes('number')))) {
      add('breaking', where, `type narrowed from ${tx.join('|')} to ${ty.join('|')}`);
    }
    if (Array.isArray(x.enum) && Array.isArray(y.enum)) {
      const gone = (x.enum as unknown[]).filter((v) => !(y.enum as unknown[]).includes(v));
      if (gone.length) add('breaking', where, `enum values no longer accepted: ${gone.join(', ')}`);
    } else if (!Array.isArray(x.enum) && Array.isArray(y.enum)) add('breaking', where, 'now limited to an enum');
    if (x.pattern !== y.pattern && y.pattern !== undefined) add('breaking', where, `pattern changed to ${String(y.pattern)}`);
    for (const k of ['maxLength', 'maximum', 'maxItems', 'exclusiveMaximum'] as const) {
      if (y[k] !== undefined && (x[k] === undefined || (y[k] as number) < (x[k] as number))) add('breaking', where, `${k} tightened to ${String(y[k])}`);
    }
    for (const k of ['minLength', 'minimum', 'minItems', 'exclusiveMinimum', 'minProperties'] as const) {
      if (y[k] !== undefined && (x[k] === undefined || (y[k] as number) > (x[k] as number))) add('breaking', where, `${k} tightened to ${String(y[k])}`);
    }
    const px = (x.properties as Json) ?? {};
    const py = (y.properties as Json) ?? {};
    const rx = new Set((x.required as string[]) ?? []);
    for (const k of Object.keys(px)) {
      if (!(k in py)) add('breaking', `${where}.${k}`, 'field no longer accepted');
      else requestSchema(px[k], py[k], `${where}.${k}`, depth + 1);
    }
    for (const r of (y.required as string[]) ?? []) {
      if (!rx.has(r)) add('breaking', `${where}.${r}`, k(r, px) ? 'field is now required' : 'new required field');
    }
    if (x.items || y.items) requestSchema(x.items, y.items, `${where}[]`, depth + 1);
  };
  const k = (name: string, props: Json) => name in props;

  /** Response side: what the partner reads must stay there, with the same type. */
  const responseSchema = (bs: unknown, hs: unknown, where: string, depth = 0) => {
    if (depth > 20) return;
    const x = b.norm(bs);
    const y = h.norm(hs);
    const tx = types(x);
    const ty = types(y);
    if (tx.length && ty.length && ty.some((t) => !tx.includes(t) && !(t === 'integer' && tx.includes('number')))) {
      add('breaking', where, `type changed from ${tx.join('|')} to ${ty.join('|')}`);
    }
    if (Array.isArray(x.enum) && Array.isArray(y.enum)) {
      const added = (y.enum as unknown[]).filter((v) => !(x.enum as unknown[]).includes(v));
      if (added.length) add('warning', where, `new enum values in answers: ${added.join(', ')}`);
    }
    const px = (x.properties as Json) ?? {};
    const py = (y.properties as Json) ?? {};
    const ry = new Set((y.required as string[]) ?? []);
    for (const key of Object.keys(px)) {
      if (!(key in py)) add('breaking', `${where}.${key}`, 'field removed from the answer');
      else responseSchema(px[key], py[key], `${where}.${key}`, depth + 1);
    }
    for (const r of (x.required as string[]) ?? []) {
      if (r in py && !ry.has(r)) add('breaking', `${where}.${r}`, 'field is no longer always present');
    }
    if (x.items || y.items) responseSchema(x.items, y.items, `${where}[]`, depth + 1);
  };

  const params = (doc: Json, r: ReturnType<typeof makeResolver>, pathItem: Json, op: Json) => {
    const map = new Map<string, Json>();
    for (const p of [...((pathItem.parameters as unknown[]) ?? []), ...((op.parameters as unknown[]) ?? [])]) {
      const d = r.deref(p);
      if (d.in === 'query' || d.in === 'path') map.set(`${d.in}:${d.name}`, d);
    }
    return map;
  };

  const bp = (base.paths ?? {}) as Json;
  const hp = (head.paths ?? {}) as Json;
  for (const [path, bItem] of Object.entries(bp)) {
    for (const m of METHODS) {
      const bo = (bItem as Json)[m] as Json | undefined;
      if (!bo) continue;
      const where = `${m.toUpperCase()} ${path}`;
      const hItem = hp[path] as Json | undefined;
      const ho = hItem?.[m] as Json | undefined;
      if (!ho) {
        add('breaking', where, 'operation removed');
        continue;
      }
      // parameters
      const bpar = params(base, b, bItem as Json, bo);
      const hpar = params(head, h, hItem!, ho);
      for (const [key, p] of bpar) {
        const q = hpar.get(key);
        if (!q) add('breaking', `${where} ${key}`, 'parameter no longer accepted');
        else requestSchema(p.schema, q.schema, `${where} ${key}`);
      }
      for (const [key, q] of hpar) if (!bpar.has(key) && q.required === true) add('breaking', `${where} ${key}`, 'new required parameter');
      // request body
      const bb = b.deref(bo.requestBody);
      const hb = h.deref(ho.requestBody);
      const bSchema = ((bb.content as Json)?.['application/json'] as Json | undefined)?.schema;
      const hSchema = ((hb.content as Json)?.['application/json'] as Json | undefined)?.schema;
      if (!bo.requestBody && ho.requestBody && hb.required === true) add('breaking', `${where} body`, 'a body is now required');
      if (bb.required !== true && hb.required === true && bo.requestBody) add('breaking', `${where} body`, 'the body is now required');
      if (bSchema && hSchema) requestSchema(bSchema, hSchema, `${where} body`);
      else if (bSchema && !hSchema) add('breaking', `${where} body`, 'body no longer accepted');
      // 2xx answers
      const br = (bo.responses ?? {}) as Json;
      const hr = (ho.responses ?? {}) as Json;
      for (const code of Object.keys(br).filter((c) => /^2\d\d$/.test(c))) {
        if (!(code in hr)) {
          add('breaking', `${where} ${code}`, 'success status removed');
          continue;
        }
        const x = ((b.deref(br[code]).content as Json)?.['application/json'] as Json | undefined)?.schema;
        const y = ((h.deref(hr[code]).content as Json)?.['application/json'] as Json | undefined)?.schema;
        if (x && y) responseSchema(x, y, `${where} ${code}`);
        else if (x && !y) add('breaking', `${where} ${code}`, 'answer body removed');
      }
    }
  }
  return out;
}

// ----------------------------------------------------------------- command line
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const sdk = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const baseArg = args.includes('--base') ? args[args.indexOf('--base') + 1] : undefined;
  const allow = args.includes('--allow-breaking') || process.env.OPENAPI_ALLOW_BREAKING === '1';
  const file = 'openapi/partner-api.v1.yaml';
  const show = (ref: string) => execFileSync('git', ['show', `${ref}:${file}`], { cwd: sdk, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  let baseText: string | null = null;
  let used = '';
  for (const ref of baseArg ? [baseArg] : ['origin/master', 'master']) {
    try {
      baseText = show(ref);
      used = ref;
      break;
    } catch {
      // try the next ref
    }
  }
  if (baseText === null) {
    console.error(`no base document at ${baseArg ?? 'origin/master or master'}`);
    process.exit(2);
  }
  const findings = diffDocuments(parse(baseText) as Json, parse(readFileSync(resolve(sdk, file), 'utf8')) as Json);
  for (const f of findings) console.log(`${f.level === 'breaking' ? 'BREAKING' : 'warning '}  ${f.where}: ${f.what}`);
  const breaking = findings.filter((f) => f.level === 'breaking').length;
  console.log(`compared with ${used}: ${breaking} breaking, ${findings.length - breaking} warning(s)`);
  if (breaking && !allow) process.exit(1);
}
