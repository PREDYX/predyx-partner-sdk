import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkRequest, checkResponse, PredyxContractError, responseChecker } from '../src/contract.ts';
import { createTestBridge, generateKeyPair, PredyxClient } from '../src/index.ts';

describe('contract checks', () => {
  it('a documented answer passes; a missing or mistyped field is reported; extra fields are fine', () => {
    const balance = { partnerId: 'p_00112233445566aa', availableSats: '100', reservedSats: '0', totalSats: '100' };
    const ok = checkResponse('GET', '/v1/balance', 200, balance);
    assert.ok(Array.isArray(ok));
    const problems = checkResponse('GET', '/v1/balance', 200, { partnerId: 'p_00112233445566aa' });
    assert.ok(Array.isArray(problems) && problems.some((p) => p.rule === 'required'), JSON.stringify(problems));
    const typed = checkResponse('GET', '/v1/balance', 200, { ...balance, availableSats: 100 });
    assert.ok(Array.isArray(typed) && typed.some((p) => p.path === '/availableSats' && p.rule === 'type'), JSON.stringify(typed));
    assert.deepEqual(checkResponse('GET', '/v1/balance', 200, { ...balance, newField: 1 }), ok);
  });

  it('an undocumented route or status is reported as such', () => {
    assert.equal(checkResponse('GET', '/v1/nothing', 200, {}), 'undocumented');
    assert.equal(checkResponse('GET', '/v1/balance', 299, {}), 'undocumented');
    assert.equal(checkRequest('GET', '/v1/nothing'), 'unknown_route');
  });

  it("responseChecker('throw') fails the call; a collector gets every mismatch", async () => {
    const keys = generateKeyPair();
    const fetchImpl = (async () => new Response(JSON.stringify({ partnerId: 'p_00112233445566aa' }), { status: 200 })) as typeof fetch;
    const strict = new PredyxClient({ keyId: 'pk_0123456789abcdef01234567', privateKey: keys.privateKeyPem, fetch: fetchImpl, onResponse: responseChecker('throw') });
    await assert.rejects(strict.balance(), (e: unknown) => e instanceof PredyxContractError && e.path === '/v1/balance');
    const seen: PredyxContractError[] = [];
    const collect = new PredyxClient({ keyId: 'pk_0123456789abcdef01234567', privateKey: keys.privateKeyPem, fetch: fetchImpl, onResponse: responseChecker((e) => seen.push(e)) });
    await collect.balance();
    assert.equal(seen.length, 1);
  });

  it('the SDK test bridge answers in the documented shapes', async () => {
    const bridge = createTestBridge();
    const keys = generateKeyPair();
    const mismatches: string[] = [];
    const c = new PredyxClient({
      keyId: 'pk_0123456789abcdef01234567',
      privateKey: keys.privateKeyPem,
      fetch: bridge.fetch,
      onResponse: responseChecker((e) => mismatches.push(e.message)),
    });
    await c.balance();
    await c.users.create({ externalUserId: 'u-1' });
    await c.users.get('u-1');
    await c.users.list({ limit: 10 });
    await c.users.allocate('u-1', { amountSats: 5000 });
    const m = await c.markets.create({ title: 'Will it rain?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 100000 } as never);
    await c.markets.get(m.marketId);
    await c.markets.list({ limit: 10 });
    await c.markets.list({ sort: 'ending', category: 'weather', q: 'rain' });
    await c.categories();
    await c.trades.create({ externalUserId: 'u-1', marketId: m.marketId, outcomeId: m.outcomes[0]!.outcomeId, side: 'buy', amountSats: 1000 });
    await c.users.positions('u-1');
    await c.users.takeBack('u-1', { amountSats: 100 });
    await c.events.list({ limit: 10 });
    await c.markets.prices(m.marketId);
    await c.prices.many([m.marketId]);
    await c.markets.quote(m.marketId, { outcomeId: m.outcomes[0]!.outcomeId, amountSats: 1000 });
    await c.markets.chart(m.marketId, '1d');
    await c.markets.orderbook(m.marketId, m.outcomes[0]!.outcomeId);
    await c.markets.trades(m.marketId, { limit: 10 });
    await c.users.orders('u-1', m.marketId);
    await c.users.transactions('u-1', { limit: 10 });
    assert.deepEqual(mismatches, []);
  });
});
