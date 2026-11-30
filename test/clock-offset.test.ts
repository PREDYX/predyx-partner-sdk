import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
// The real bridge-auth checks, with the answer shaped the way the bridge nginx shapes it.
import { Authorizer } from '../../bridge-auth/src/authorize.ts';
import { CachedKeySource, type KeyRecord } from '../../bridge-auth/src/key-source.ts';
import { MemoryBridgeStore } from '../../bridge-auth/src/store.ts';
import { generateKeyPair, PredyxApiError, PredyxClient } from '../src/index.ts';

const KEY_ID = 'pk_0123456789abcdef01234567';
const LOCAL = 1_790_000_000_000; // the partner server's clock (ms)

function bridge(publicKey: string, offsetMs: number) {
  const record: KeyRecord = { keyId: KEY_ID, partnerId: 'p_00112233445566aa', publicKey, scopes: ['balances'], allowedIps: [], keyStatus: 'ACTIVE', expiresAt: null, partnerStatus: 'ACTIVE' };
  const bridgeNow = () => LOCAL + offsetMs;
  const auth = new Authorizer({
    keys: new CachedKeySource({ fetchKey: async () => record }),
    store: new MemoryBridgeStore(bridgeNow),
    tokenKey: generateKeyPairSync('ed25519').privateKey,
    now: bridgeNow,
  });
  const attempts: Array<{ status: number; nonce: string; idem: string | null }> = [];
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const d = await auth.authorize({ method: init.method!, uri: u.pathname + u.search, clientIp: '203.0.113.7', headers });
    const status = d.ok ? 200 : d.status;
    attempts.push({ status, nonce: headers['x-predyx-nonce']!, idem: headers['idempotency-key'] ?? null });
    if (d.ok) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    // bridge.conf.template @bridge_denied
    if (d.error === 'stale_timestamp') {
      return new Response(JSON.stringify({ error: 'stale_timestamp', serverTime: d.serverTime }), { status: 401, headers: { 'x-predyx-server-time': String(d.serverTime) } });
    }
    return new Response(JSON.stringify({ error: d.error }), { status: d.status });
  }) as typeof fetch;
  return { f, attempts };
}

describe('clock offset correction', () => {
  const keys = generateKeyPair();
  const client = (f: typeof fetch) => new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: f, now: () => LOCAL, retries: 0 });

  it('bridge 120 s ahead: the first request learns the offset and passes on one resend; later ones pass first time', async () => {
    const b = bridge(keys.publicKey, 120_000);
    const c = client(b.f);
    assert.deepEqual(await c.users.allocate('emre', { amountSats: 1000 }), { ok: true });
    assert.equal(b.attempts.length, 2);
    assert.equal(b.attempts[0]!.status, 401);
    assert.equal(b.attempts[1]!.status, 200);
    assert.notEqual(b.attempts[0]!.nonce, b.attempts[1]!.nonce, 'a fresh nonce on the resend');
    assert.ok(b.attempts[0]!.idem && b.attempts[0]!.idem === b.attempts[1]!.idem, 'the same Idempotency-Key');
    assert.equal(c.clockOffsetMs, 120_000);
    await c.balance();
    await c.users.allocate('emre', { amountSats: 1000 });
    assert.deepEqual(b.attempts.slice(2).map((a) => a.status), [200, 200]);
  });

  it('bridge 120 s behind: the same, the other way', async () => {
    const b = bridge(keys.publicKey, -120_000);
    const c = client(b.f);
    await c.balance();
    assert.deepEqual(b.attempts.map((a) => a.status), [401, 200]);
    assert.equal(c.clockOffsetMs, -120_000);
  });

  it('a small offset inside the bridge window needs no correction', async () => {
    const b = bridge(keys.publicKey, 30_000);
    const c = client(b.f);
    await c.balance();
    assert.deepEqual(b.attempts.map((a) => a.status), [200]);
    assert.equal(c.clockOffsetMs, 0);
  });

  it('a 2 hour offset is not corrected: one attempt, a clear error', async () => {
    const b = bridge(keys.publicKey, 2 * 3_600_000);
    const c = client(b.f);
    await assert.rejects(c.balance(), (e: unknown) => e instanceof PredyxApiError && e.status === 401 && e.code === 'stale_timestamp' && /7200 s behind the bridge's.*NTP/.test(e.message));
    assert.equal(b.attempts.length, 1);
    assert.equal(c.clockOffsetMs, 0);
  });

  it('resends only once: a second stale answer is returned as is', async () => {
    let n = 0;
    const f = (async () => {
      n++;
      // a bridge whose clock keeps jumping: every answer says another time
      return new Response(JSON.stringify({ error: 'stale_timestamp', serverTime: Math.floor(LOCAL / 1000) + 200 * n }), { status: 401, headers: { 'x-predyx-server-time': String(Math.floor(LOCAL / 1000) + 200 * n) } });
    }) as typeof fetch;
    await assert.rejects(client(f).balance(), (e: unknown) => e instanceof PredyxApiError && e.code === 'stale_timestamp');
    assert.equal(n, 2);
  });

  it('a stale answer without the server time (older bridge) is returned as is', async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(JSON.stringify({ error: 'stale_timestamp' }), { status: 401 });
    }) as typeof fetch;
    await assert.rejects(client(f).balance(), (e: unknown) => e instanceof PredyxApiError && e.code === 'stale_timestamp');
    assert.equal(n, 1);
  });
});
