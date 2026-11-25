import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.ts';

const dir = mkdtempSync(join(tmpdir(), 'predyx-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function run(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l), cwd: dir });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('predyx CLI', () => {
  it('keygen writes a private key whose printed public key verifies its signatures', () => {
    const r = run(['keygen', '--out', './k1.pem']);
    assert.equal(r.code, 0, r.err);
    const pem = readFileSync(join(dir, 'k1.pem'), 'utf8');
    assert.match(pem, /^-----BEGIN PRIVATE KEY-----/);
    const printed = /^\s{2}([A-Za-z0-9_-]{43})$/m.exec(r.out)?.[1];
    assert.ok(printed, r.out);
    const pub = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: printed }, format: 'jwk' });
    const sig = sign(null, Buffer.from('hello'), createPrivateKey(pem));
    assert.ok(verify(null, Buffer.from('hello'), pub, sig));
    assert.match(r.out, /Next steps/);
    // The private key itself is never printed.
    assert.doesNotMatch(r.out, /BEGIN PRIVATE KEY/);
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'k1.pem')).mode & 0o777, 0o600);
  });

  it('refuses to overwrite an existing file unless --force', () => {
    writeFileSync(join(dir, 'k2.pem'), 'old');
    const r = run(['keygen', '--out', 'k2.pem']);
    assert.equal(r.code, 1);
    assert.match(r.err, /already exists/);
    assert.equal(readFileSync(join(dir, 'k2.pem'), 'utf8'), 'old');
    const f = run(['keygen', '--out=k2.pem', '--force']);
    assert.equal(f.code, 0, f.err);
    assert.match(readFileSync(join(dir, 'k2.pem'), 'utf8'), /BEGIN PRIVATE KEY/);
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'k2.pem')).mode & 0o777, 0o600);
  });

  it('prints help, and rejects unknown commands and options', () => {
    assert.match(run(['--help']).out, /Usage: predyx <command>/);
    assert.match(run(['keygen', '-h']).out, /--force/);
    assert.equal(run([]).code, 1);
    assert.equal(run(['nope']).code, 1);
    assert.equal(run(['keygen', '--bogus']).code, 1);
    assert.equal(run(['keygen', '--out']).code, 1);
    assert.equal(run(['keygen', '--out', '.']).code, 1);
  });

  it('runs as the package bin', () => {
    const bin = resolve(fileURLToPath(import.meta.url), '../../bin/predyx.ts');
    const out = execFileSync(process.execPath, [bin, 'keygen', '--out', join(dir, 'k3.pem')], { encoding: 'utf8' });
    assert.match(out, /Public key/);
    assert.match(readFileSync(join(dir, 'k3.pem'), 'utf8'), /BEGIN PRIVATE KEY/);
  });
});
