import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PARTNER_REQUEST_OPERATIONS } from '../openapi/partner-request-schemas.ts';
import { findOperation, invalidRequestAnswer, validatePartnerRequest, type SchemaProblem } from '../openapi/partner-request-validator.ts';
import { generateKeyPair, PredyxClient } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const MARKET = '0b7e6a52-6f3c-4f7e-9d2a-3f1b2c4d5e6f';
const OUTCOME = '5a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

/** Problems of one request given as method, /v1 path with query, and body. */
function problems(method: string, pathAndQuery: string, body?: unknown): SchemaProblem[] | 'no_operation' {
  const [path, query = ''] = pathAndQuery.split('?');
  const found = findOperation(PARTNER_REQUEST_OPERATIONS, method, path!);
  if (!found) return 'no_operation';
  return validatePartnerRequest(found.op, found.params, query, body);
}
const rules = (p: SchemaProblem[] | 'no_operation') => (p === 'no_operation' ? p : p.map((x) => `${x.in}:${x.path}:${x.rule}`));

describe('partner request schemas', () => {
  it('the generated schemas and every copy are up to date with the OpenAPI document', () => {
    execFileSync(process.execPath, [resolve(here, '../scripts/gen-request-schemas.ts'), '--check'], { stdio: 'pipe' });
  });

  it('valid requests pass', () => {
    assert.deepEqual(problems('POST', '/v1/users/u-42/allocate', { amountSats: '1000' }), []);
    assert.deepEqual(problems('POST', '/v1/trades', { externalUserId: 'u-42', marketId: MARKET, outcomeId: OUTCOME, side: 'buy', amountSats: 1000 }), []);
    assert.deepEqual(problems('POST', '/v1/orders', { externalUserId: 'u-42', marketId: MARKET, outcomeId: OUTCOME, side: 'buy', type: 'limit', shares: 10, price: 0.4 }), []);
    assert.deepEqual(problems('GET', '/v1/users?q=em&limit=10'), []);
    assert.deepEqual(problems('GET', `/v1/markets/${MARKET}/chart?period=1d`), []);
    assert.deepEqual(problems('POST', `/v1/markets/${MARKET}/pause`), []);
    assert.deepEqual(problems('POST', `/v1/markets/${MARKET}/pause`, {}), []);
    assert.deepEqual(problems('POST', '/v1/users/batch', { users: [{ externalUserId: 'a-1' }, { externalUserId: 'a-2', displayName: 'Ann' }] }), []);
  });

  it('a literal path wins over a parameter (/v1/users/batch is not a user id)', () => {
    const found = findOperation(PARTNER_REQUEST_OPERATIONS, 'POST', '/v1/users/batch');
    assert.equal(found?.op.path, '/v1/users/batch');
    assert.equal(findOperation(PARTNER_REQUEST_OPERATIONS, 'GET', '/v1/fees/platform')?.op.path, '/v1/fees/platform');
  });

  it('unknown field, wrong type, missing field, bad enum', () => {
    const trade = { externalUserId: 'u-42', marketId: MARKET, outcomeId: OUTCOME, side: 'buy', amountSats: 1000 };
    assert.deepEqual(rules(problems('POST', '/v1/trades', { ...trade, maxPrice: 0.5 })), ['body:/maxPrice:unknown_field']);
    assert.deepEqual(rules(problems('POST', '/v1/trades', { ...trade, amountSats: true })), ['body:/amountSats:type']);
    const { side: _s, ...noSide } = trade;
    assert.deepEqual(rules(problems('POST', '/v1/trades', noSide)), ['body:/side:required']);
    assert.deepEqual(rules(problems('POST', '/v1/trades', { ...trade, side: 'hold' })), ['body:/side:enum']);
    assert.deepEqual(rules(problems('POST', '/v1/users/u-42/allocate', { amountSats: '0' })), ['body:/amountSats:pattern']);
    assert.deepEqual(rules(problems('POST', '/v1/users/u-42/allocate')), ['body::required']);
    assert.deepEqual(rules(problems('POST', `/v1/markets/${MARKET}/pause`, { force: true })), ['body:/force:unknown_field']);
    assert.deepEqual(rules(problems('POST', '/v1/users/batch', { users: [{ externalUserId: 'a-1', admin: true }] })), ['body:/users/0/admin:unknown_field']);
  });

  it('query: unknown, repeated, wrong type, out of range', () => {
    assert.deepEqual(rules(problems('GET', '/v1/users?limit=10&debug=1')), ['query:debug:unknown_parameter']);
    assert.deepEqual(rules(problems('GET', '/v1/users?limit=10&limit=20')), ['query:limit:repeated_parameter']);
    assert.deepEqual(rules(problems('GET', '/v1/users?limit=ten')), ['query:limit:type']);
    assert.deepEqual(rules(problems('GET', '/v1/users?limit=500')), ['query:limit:maximum']);
    assert.deepEqual(rules(problems('GET', `/v1/markets/${MARKET}/chart?period=2d`)), ['query:period:enum']);
  });

  it('path: an id that does not match its pattern', () => {
    assert.deepEqual(rules(problems('GET', '/v1/markets/not-a-uuid')), ['path:marketId:format']);
    assert.deepEqual(rules(problems('GET', '/v1/markets/%E0%A4%A')), ['path:marketId:bad_encoding']);
  });

  it('the 400 answer has one shape and never echoes the value', () => {
    const p = problems('POST', '/v1/trades', { externalUserId: 'u', marketId: MARKET, outcomeId: OUTCOME, side: 'buy', secret: 'do-not-echo' });
    assert.notEqual(p, 'no_operation');
    const answer = invalidRequestAnswer(p as SchemaProblem[]);
    assert.deepEqual(Object.keys(answer), ['error', 'message', 'details']);
    assert.equal(answer.error, 'invalid_request');
    assert.equal(answer.message, 'Unknown field: secret');
    assert.ok(!JSON.stringify(answer).includes('do-not-echo'));
    // names that are not plain identifiers are not echoed either
    const odd = problems('GET', '/v1/users?%3Cscript%3E=1') as SchemaProblem[];
    assert.deepEqual(rules(odd), ['query:?:unknown_parameter']);
  });

  it('at most 20 problems are listed', () => {
    const body = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, 1]));
    const p = problems('POST', '/v1/users/u-42/allocate', body) as SchemaProblem[];
    assert.equal(p.length, 20);
  });
});

describe('the SDK only sends what the schema defines', () => {
  it('every typed call of PredyxClient passes the request validator', async () => {
    const keys = generateKeyPair();
    const seen: string[] = [];
    const bad: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const p = problems(init.method!, u.pathname + u.search, body);
      seen.push(`${init.method} ${u.pathname}`);
      if (p === 'no_operation' || p.length) bad.push(`${init.method} ${u.pathname}${u.search} ${JSON.stringify(p)}`);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const c = new PredyxClient({ keyId: 'pk_0123456789abcdef01234567', privateKey: keys.privateKeyPem, fetch: fetchImpl });
    await c.balance();
    await c.users.create({ externalUserId: 'u-42', displayName: 'Ann' });
    await c.users.createMany([{ externalUserId: 'u-43' }]);
    await c.users.list({ q: 'em', sort: 'created_desc' as never, limit: 10, cursor: 'abc' });
    await c.users.get('u-42');
    await c.users.allocate('u-42', { amountSats: 5000 });
    await c.users.takeBack('u-42', { amountSats: '100' });
    await c.users.transactions('u-42', { limit: 10 });
    await c.users.positions('u-42', { status: 'open', page: 1, limit: 20 });
    await c.users.orders('u-42', MARKET);
    await c.statements({ from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z', limit: 10, types: ['allocate'] as never });
    await c.deposits.create({ amountSats: 10000 });
    await c.deposits.get(MARKET);
    await c.withdrawals.list({ limit: 5 });
    await c.withdrawals.get(MARKET);
    await c.reconciliation();
    await c.pnl({ range: 'weekly' });
    await c.markets.create({ title: 'Will it rain?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 100000 } as never);
    await c.markets.list({ status: 'open', limit: 10 });
    await c.markets.list({ status: 'closed', sort: 'ending', category: 'sports', type: 'binary', pricing: 'clob', q: 'rain', limit: 20, cursor: 'abc' });
    await c.categories();
    await c.markets.get(MARKET);
    await c.markets.update(MARKET, { title: 'New title' });
    await c.markets.pause(MARKET);
    await c.markets.resume(MARKET);
    await c.markets.trades(MARKET, { limit: 10 });
    await c.markets.pnl(MARKET, 'weekly');
    await c.markets.prices(MARKET);
    await c.prices.many([MARKET, OUTCOME]);
    await c.markets.quote(MARKET, { outcomeId: OUTCOME, amountSats: 1000 });
    await c.markets.chart(MARKET, '1d');
    await c.markets.orderbook(MARKET, OUTCOME);
    await c.markets.resolve(MARKET, OUTCOME);
    await c.markets.eliminate(MARKET, OUTCOME);
    await c.markets.freeze(MARKET, OUTCOME);
    await c.markets.unfreeze(MARKET, OUTCOME);
    await c.markets.void(MARKET);
    await c.markets.collect(MARKET);
    await c.markets.settlementPreview(MARKET);
    await c.fees.get();
    await c.fees.set({ buyBps: 10, sellBps: null });
    await c.fees.platform();
    await c.trades.create({ externalUserId: 'u-42', marketId: MARKET, outcomeId: OUTCOME, side: 'buy', amountSats: 1000 });
    await c.orders.create({ externalUserId: 'u-42', marketId: MARKET, outcomeId: OUTCOME, side: 'buy', type: 'limit', shares: 10, price: 0.4 } as never);
    await c.orders.cancel('ord-12345678', 'u-42');
    await c.events.list({ after: '12', limit: 10, types: ['trade.filled'] });
    assert.deepEqual(bad, []);
    assert.ok(seen.length >= 40);
  });
});
