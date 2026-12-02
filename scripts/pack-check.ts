// Packs the SDK, installs the tarball into an empty folder like a partner would, and imports it.
// Catches what the repo's own tests cannot: missing files in the package, TypeScript left in it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'predyx-sdk-pack-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (args: string[], cwd: string) => execFileSync(npm, args, { cwd, stdio: 'pipe', shell: process.platform === 'win32' }).toString();

try {
  run(['pack', '--pack-destination', work], root);
  const tarball = readdirSync(work).find((f) => f.endsWith('.tgz'));
  if (!tarball) throw new Error('npm pack produced no tarball');
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'pack-check', private: true, type: 'module' }));
  run(['install', '--no-audit', '--no-fund', join(work, tarball)], work);
  writeFileSync(
    join(work, 'check.mjs'),
    `import { PredyxClient, verifyWebhook, generateKeyPair } from '@predyxcom/partner-sdk';
const k = generateKeyPair();
const c = new PredyxClient({ keyId: 'pk_000000000000000000000000', privateKey: k.privateKeyPem, baseUrl: 'https://bridge.predyx.com' });
if (typeof c.request !== 'function' || typeof verifyWebhook !== 'function') throw new Error('exports missing');
import { checkRequest, checkResponse } from '@predyxcom/partner-sdk/contract';
if (checkRequest('GET', '/v1/balance').length !== 0) throw new Error('contract checkRequest');
if (checkResponse('GET', '/v1/nothing', 200, {}) !== 'undocumented') throw new Error('contract checkResponse');
console.log('import ok');`,
  );
  console.log(execFileSync(process.execPath, ['check.mjs'], { cwd: work }).toString().trim());
  const cli = execFileSync(process.execPath, [join(work, 'node_modules/@predyxcom/partner-sdk/dist/bin/predyx.js'), '--help'], { cwd: work }).toString();
  if (!/keygen/.test(cli)) throw new Error('CLI help does not mention keygen');
  console.log('cli ok');
} finally {
  rmSync(work, { recursive: true, force: true });
}
