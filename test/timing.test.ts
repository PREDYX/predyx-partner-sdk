import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseBridgeTiming, parseServerTiming, PredyxClient, type RequestTiming } from '../src/client.ts';
import { generateKeyPair } from '../src/index.ts';

const KEY_ID = 'pk_0123456789abcdef01234567';
const keys = generateKeyPair();

describe('onTiming', () => {
  it('parses Server-Timing and X-Bridge-Timing', () => {
    assert.deepEqual(parseServerTiming('guard;dur=0.81, payment_http;dur=3.1;desc="x2", total;dur=12.35'), {
      guard: 0.81,
      payment_http: 3.1,
      total: 12.35,
    });
    assert.equal(parseServerTiming('cache, x;desc="y"'), undefined);
    assert.equal(parseServerTiming(null), undefined);
    assert.deepEqual(parseBridgeTiming('parse=0.05;key=0.02(hit);sig=0.10;total=1.40'), { parse: 0.05, key: 0.02, sig: 0.1, total: 1.4 });
    assert.equal(parseBridgeTiming(''), undefined);
  });

  it('reports once per request with attempts, status and parsed headers; the answer is unchanged', async () => {
    const seen: RequestTiming[] = [];
    let calls = 0;
    const f = (async () => {
      calls++;
      if (calls === 1) return new Response('{"error":"temporarily_unavailable"}', { status: 503 });
      return new Response('{"availableSats":"5"}', {
        status: 200,
        headers: {
          'server-timing': 'guard;dur=0.5, total;dur=4',
          'x-bridge-timing': 'key=0.10(core);total=1.20',
          'x-request-id': 'rid-1',
        },
      });
    }) as typeof fetch;
    const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: f, sleep: async () => {}, onTiming: (t) => seen.push(t) });
    assert.deepEqual(await client.request('GET', '/v1/balance', { query: { secret: 'x' } }), { availableSats: '5' });
    assert.equal(seen.length, 1);
    const t = seen[0]!;
    assert.equal(t.method, 'GET');
    assert.equal(t.path, '/v1/balance');
    assert.equal(t.status, 200);
    assert.equal(t.ok, true);
    assert.equal(t.attempts, 2);
    assert.equal(t.requestId, 'rid-1');
    assert.ok(t.totalMs >= t.lastAttemptMs && t.lastAttemptMs >= 0);
    assert.deepEqual(t.serverTiming, { guard: 0.5, total: 4 });
    assert.deepEqual(t.bridgeTiming, { key: 0.1, total: 1.2 });
  });

  it('reports API errors and network errors; a throwing callback changes nothing', async () => {
    const seen: RequestTiming[] = [];
    const denied = new PredyxClient({
      keyId: KEY_ID,
      privateKey: keys.privateKeyPem,
      fetch: (async () => new Response('{"error":"scope_denied"}', { status: 403 })) as typeof fetch,
      onTiming: (t) => {
        seen.push(t);
        throw new Error('callback bug');
      },
    });
    await assert.rejects(denied.request('GET', '/v1/balance'), (e: Error & { status?: number }) => e.status === 403);
    assert.equal(seen[0]!.status, 403);
    assert.equal(seen[0]!.ok, false);
    assert.equal(seen[0]!.serverTiming, undefined);

    const offline = new PredyxClient({
      keyId: KEY_ID,
      privateKey: keys.privateKeyPem,
      retries: 1,
      sleep: async () => {},
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
      onTiming: (t) => seen.push(t),
    });
    await assert.rejects(offline.request('GET', '/v1/balance'));
    assert.equal(seen[1]!.status, null);
    assert.equal(seen[1]!.attempts, 2);
  });
});
