import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
// The real verifier, so the SDK and bridge-auth can never drift apart unnoticed.
import { Authorizer } from '../../bridge-auth/src/authorize.ts';
import { verifyInternalToken } from '../../bridge-auth/src/internal-token.ts';
import { CachedKeySource, type KeyRecord } from '../../bridge-auth/src/key-source.ts';
import { MemoryBridgeStore } from '../../bridge-auth/src/store.ts';
import { createHandler, generateKeyPair, PredyxApiError, PredyxClient, verifyWebhook, WebhookVerificationError } from '../src/index.ts';

const KEY_ID = 'pk_0123456789abcdef01234567';
const PARTNER = 'p_00112233445566aa';
const tokenKeys = generateKeyPairSync('ed25519');

/** fetch that runs each request through bridge-auth's Authorizer, then a stand-in service. */
function bridgeFetch(publicKey: string, service: (method: string, path: string, body: unknown, idem: string | null) => { status: number; body: unknown }) {
  const record: KeyRecord = { keyId: KEY_ID, partnerId: PARTNER, publicKey, scopes: ['balances', 'markets', 'trade', 'resolve'], allowedIps: [], keyStatus: 'ACTIVE', expiresAt: null, partnerStatus: 'ACTIVE' };
  const auth = new Authorizer({ keys: new CachedKeySource({ fetchKey: async () => record }), store: new MemoryBridgeStore(), tokenKey: tokenKeys.privateKey });
  const calls: Array<{ method: string; uri: string; idem: string | null; token: boolean }> = [];
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const uri = u.pathname + u.search;
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const d = await auth.authorize({ method: init.method!, uri, clientIp: '203.0.113.7', headers });
    if (!d.ok) return new Response(JSON.stringify({ error: d.error }), { status: d.status });
    const body = init.body ? Buffer.from(String(init.body)) : Buffer.alloc(0);
    const v = verifyInternalToken(d.token, { method: init.method!, path: uri, body }, tokenKeys.publicKey);
    calls.push({ method: init.method!, uri, idem: headers['idempotency-key'] ?? null, token: v.ok });
    const r = service(init.method!, u.pathname, init.body ? JSON.parse(String(init.body)) : undefined, headers['idempotency-key'] ?? null);
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { f, calls };
}

describe('PredyxClient against the real bridge-auth verifier', () => {
  const keys = generateKeyPair();

  it('signs requests bridge-auth accepts, with the body bound into the token', async () => {
    const b = bridgeFetch(keys.publicKey, (_m, path) => ({ status: 200, body: path === '/v1/balance' ? { availableSats: '100' } : { ok: true } }));
    const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: b.f });
    assert.deepEqual(await client.balance(), { availableSats: '100' });
    await client.users.allocate('emre', { amountSats: 5000 });
    await client.users.list({ q: 'em', limit: 10 });
    await client.events.list({ after: '12', types: ['trade.filled', 'payout.credited'] });
    await client.orders.cancel('ord-12345678', 'emre');
    assert.deepEqual(b.calls.map((c) => [c.method, c.uri, c.token]), [
      ['GET', '/v1/balance', true],
      ['POST', '/v1/users/emre/allocate', true],
      ['GET', '/v1/users?q=em&limit=10', true],
      ['GET', '/v1/events?after=12&types=trade.filled%2Cpayout.credited', true],
      ['DELETE', '/v1/orders/ord-12345678?externalUserId=emre', true],
    ]);
    // Money routes carry an Idempotency-Key the client made; reads do not.
    assert.match(b.calls[1]!.idem!, /^[0-9a-f-]{36}$/);
    assert.equal(b.calls[0]!.idem, null);
  });

  it('keeps the Idempotency-Key across retries and re-signs every attempt (new nonce)', async () => {
    let n = 0;
    const b = bridgeFetch(keys.publicKey, () => (++n < 3 ? { status: 503, body: { error: 'temporarily_unavailable' } } : { status: 201, body: { transactionId: 't1' } }));
    const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: b.f, sleep: async () => undefined });
    assert.deepEqual(await client.users.allocate('emre', { amountSats: '10' }, { idempotencyKey: 'idem-retry-01' }), { transactionId: 't1' });
    assert.deepEqual(b.calls.map((c) => c.idem), ['idem-retry-01', 'idem-retry-01', 'idem-retry-01']);
  });

  it('turns error answers into PredyxApiError with the service or bridge code; writes without a key are not retried', async () => {
    const b = bridgeFetch(keys.publicKey, () => ({ status: 403, body: { code: 'PARTNER_LIMIT_MAX_ALLOCATE_SATS', message: 'At most 500000 sats per request' } }));
    const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: b.f });
    await assert.rejects(client.users.allocate('emre', { amountSats: 600000 }), (e: unknown) => e instanceof PredyxApiError && e.code === 'PARTNER_LIMIT_MAX_ALLOCATE_SATS' && e.isLimit);
    // A key the bridge does not know: the bridge's own code.
    const other = generateKeyPair();
    const wrong = new PredyxClient({ keyId: KEY_ID, privateKey: other.privateKeyPem, fetch: b.f });
    await assert.rejects(wrong.balance(), (e: unknown) => e instanceof PredyxApiError && e.status === 401 && e.code === 'invalid_signature');
    let calls = 0;
    const flaky = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, sleep: async () => undefined, fetch: (async () => (calls++, new Response('{}', { status: 503 }))) as typeof fetch });
    await assert.rejects(flaky.webhook.set({ enabled: true }), PredyxApiError);
    assert.equal(calls, 1);
  });

  it('iterates events page by page from a cursor', async () => {
    const pages: Record<string, unknown> = {
      '0': { events: [{ eventId: 'e1', cursor: '1' }, { eventId: 'e2', cursor: '2' }], nextCursor: '2', hasMore: true },
      '2': { events: [{ eventId: 'e3', cursor: '5' }], nextCursor: '5', hasMore: false },
    };
    const f = (async (url: string) => new Response(JSON.stringify(pages[new URL(url).searchParams.get('after') ?? '0']), { status: 200 })) as typeof fetch;
    const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: f });
    const seen: string[] = [];
    for await (const e of client.events.iterate({ limit: 2 })) seen.push(e.eventId);
    assert.deepEqual(seen, ['e1', 'e2', 'e3']);
  });

  it('refuses a key that is not Ed25519 or a malformed key id', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    assert.throws(() => new PredyxClient({ keyId: KEY_ID, privateKey: rsa }), /Ed25519/);
    assert.throws(() => new PredyxClient({ keyId: 'pk_x', privateKey: keys.privateKeyPem }), /keyId/);
  });
});

describe('verifyWebhook', () => {
  const predyx = generateKeyPairSync('ed25519');
  const pem = predyx.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const body = JSON.stringify({ id: 'evt_000000000000000000000001', type: 'trade.filled', occurredAt: '2026-11-25T10:00:00.000Z', cursor: '1', data: { externalUserId: 'u1' } });
  const at = 1_764_064_800;
  // Exactly what bridge-auth's webhook sender sends (bridge-auth/src/webhook-sender.ts).
  const header = `t=${at},v1=${sign(null, Buffer.from(`${at}.${body}`), predyx.privateKey).toString('base64')}`;

  it('accepts a genuine delivery and returns its event', () => {
    const e = verifyWebhook(body, header, { publicKey: pem, now: () => at * 1000 });
    assert.deepEqual(e, { eventId: 'evt_000000000000000000000001', type: 'trade.filled', occurredAt: '2026-11-25T10:00:00.000Z', cursor: '1', data: { externalUserId: 'u1' } });
  });

  it('refuses a changed body, an old signature, another key and a malformed header', () => {
    assert.throws(() => verifyWebhook(body.replace('u1', 'u2'), header, { publicKey: pem, now: () => at * 1000 }), WebhookVerificationError);
    assert.throws(() => verifyWebhook(body, header, { publicKey: pem, now: () => (at + 301) * 1000 }), /window/);
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.throws(() => verifyWebhook(body, header, { publicKey: other, now: () => at * 1000 }), /does not match/);
    assert.throws(() => verifyWebhook(body, 'sha256=abc', { publicKey: pem }), /malformed/);
    assert.equal(createHash('sha256').update(body).digest('hex').length, 64);
  });
});

describe('createHandler (UI kit backend)', () => {
  const keys = generateKeyPair();
  const seen: Array<[string, string, unknown]> = [];
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    seen.push([init.method!, u.pathname + u.search, init.body ? JSON.parse(String(init.body)) : undefined]);
    if (u.pathname.endsWith('/v1/trades')) return new Response(JSON.stringify({ code: 'SUB_USER_FROZEN', message: 'This user is frozen', internal: 'psu_x' }), { status: 403 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: f });
  const handle = createHandler({ client, getUserId: (req) => (req.raw as { user?: string })?.user ?? null });

  it('fills in the user from the partner session; the browser cannot choose another user', async () => {
    seen.length = 0;
    await handle({ method: 'GET', path: '/me/positions', query: { status: 'open' }, raw: { user: 'alice' } });
    await handle({ method: 'POST', path: '/orders', body: { externalUserId: 'mallory', marketId: 'm', outcomeId: 'o', side: 'buy', type: 'limit', shares: 10, price: 0.4 }, raw: { user: 'alice' } });
    assert.deepEqual(seen[0], ['GET', '/v1/users/alice/positions?status=open', undefined]);
    assert.equal((seen[1]![2] as { externalUserId: string }).externalUserId, 'alice');
  });

  it('needs a signed-in user for /me and trading, hides internal fields of errors, and only exposes listed routes', async () => {
    assert.equal((await handle({ method: 'GET', path: '/me', raw: {} })).status, 401);
    const r = await handle({ method: 'POST', path: '/trades', body: {}, raw: { user: 'alice' } });
    assert.deepEqual(r, { status: 403, body: { error: 'SUB_USER_FROZEN', message: 'This user is frozen' } });
    assert.equal((await handle({ method: 'POST', path: '/users/alice/allocate', raw: { user: 'alice' } })).status, 404);
    assert.equal((await handle({ method: 'GET', path: '/markets/../balance' })).status, 404);
    const readOnly = createHandler({ client, getUserId: () => 'alice', allowTrading: false });
    assert.equal((await readOnly({ method: 'POST', path: '/trades', body: {} })).status, 404);
  });
});
