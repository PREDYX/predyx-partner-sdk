/**
 * Contract check: every route bridge-auth lets through is described in the OpenAPI document,
 * and the document describes nothing the bridge would refuse. Run in CI next to bridge-auth.
 *
 *   node test/contract/routes-vs-openapi.ts [path/to/bridge-auth/src/routes.ts]
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const routesModule = process.argv[2] ? resolve(process.argv[2]) : resolve(here, '../../../bridge-auth/src/routes.ts');
const { ROUTES } = (await import(pathToFileURL(routesModule).href)) as { ROUTES: Array<{ method: string; pattern: string; idempotent: boolean }> };
const spec = readFileSync(resolve(here, '../../openapi/partner-api.v1.yaml'), 'utf8');

/** Paths and methods from the `paths:` block (two-space path keys, four-space method keys). */
function specOperations(yaml: string): Map<string, { idempotency: string | null }> {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^paths:\s*$/.test(l));
  if (start < 0) throw new Error('no paths: block');
  const ops = new Map<string, { idempotency: string | null }>();
  let path: string | null = null;
  let current: string | null = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\S/.test(l)) break; // next top-level key
    const p = /^ {2}(['"]?)(\/[^'":]*)\1:\s*$/.exec(l);
    if (p) {
      path = p[2]!;
      current = null;
      continue;
    }
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(l);
    if (m && path) {
      current = `${m[1]!.toUpperCase()} ${path}`;
      ops.set(current, { idempotency: null });
      continue;
    }
    const idem = /^ {6}x-predyx-idempotency:\s*(\S+)/.exec(l);
    if (idem && current) ops.get(current)!.idempotency = idem[1]!.replace(/['"]/g, '');
  }
  return ops;
}

/** bridge pattern /v1/users/${ID}/allocate -> a regex matching /v1/users/{externalUserId}/allocate */
const toRegex = (pattern: string) => new RegExp('^' + pattern.replace(/\[A-Za-z0-9\._:-\]\{1,128\}/g, '\\{[A-Za-z]+\\}') + '$');

const ops = specOperations(spec);
const problems: string[] = [];
const matched = new Set<string>();
for (const r of ROUTES) {
  const re = toRegex(r.pattern);
  const hit = [...ops.keys()].find((k) => k.startsWith(`${r.method} `) && re.test(k.slice(r.method.length + 1)));
  if (!hit) {
    problems.push(`missing in OpenAPI: ${r.method} ${r.pattern}`);
    continue;
  }
  matched.add(hit);
  const want = r.idempotent ? 'required' : 'none';
  const got = ops.get(hit)!.idempotency;
  if (got !== want) problems.push(`${hit}: x-predyx-idempotency is ${got ?? 'missing'}, bridge says ${want}`);
}
for (const k of ops.keys()) if (!matched.has(k)) problems.push(`in OpenAPI but not a bridge route: ${k}`);

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`ok: ${ROUTES.length} bridge routes, ${ops.size} OpenAPI operations, all matched`);
