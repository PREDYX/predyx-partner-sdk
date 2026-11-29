import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler, createTestBridge, generateKeyPair, PredyxClient } from '../src/index.ts';

const setup = (cacheMs?: number, user: string | null = 'u-1') => {
  const bridge = createTestBridge();
  let calls = 0;
  const counted = (async (url: string, init?: RequestInit) => {
    calls++;
    return bridge.fetch(url, init);
  }) as typeof fetch;
  const client = new PredyxClient({ keyId: 'pk_0123456789abcdef01234567', privateKey: generateKeyPair().privateKeyPem, fetch: counted, retries: 0 });
  const handler = createHandler({ client, getUserId: () => user, ...(cacheMs === undefined ? {} : { cacheMs }) });
  return { client, handler, calls: () => calls };
};

describe('UI kit handler: shared market reads', () => {
  it('the same market read within the window goes to the bridge once, also when sent at the same time', async () => {
    const { handler, calls } = setup();
    const list = (await handler({ method: 'GET', path: '/markets' })).body as { markets: Array<{ marketId: string }> };
    const before = calls();
    const id = list.markets[0]!.marketId;
    await Promise.all(Array.from({ length: 20 }, () => handler({ method: 'GET', path: `/markets/${id}/prices` })));
    await handler({ method: 'GET', path: `/markets/${id}/prices` });
    assert.equal(calls() - before, 1);
    await handler({ method: 'GET', path: '/markets' });
    assert.equal(calls() - before, 1, 'the list is cached too');
  });

  it('cacheMs: 0 sends every read', async () => {
    const { handler, calls } = setup(0);
    await handler({ method: 'GET', path: '/markets' });
    await handler({ method: 'GET', path: '/markets' });
    assert.equal(calls(), 2);
  });

  it("reads of the signed-in user are never cached", async () => {
    const { client, handler, calls } = setup();
    await client.users.create({ externalUserId: 'u-1' });
    const before = calls();
    await handler({ method: 'GET', path: '/me' });
    await handler({ method: 'GET', path: '/me' });
    assert.equal(calls() - before, 2);
  });

  it('prices of many markets in one call', async () => {
    const { handler, calls } = setup();
    const list = (await handler({ method: 'GET', path: '/markets' })).body as { markets: Array<{ marketId: string }> };
    const ids = list.markets.map((m) => m.marketId);
    const before = calls();
    const r = (await handler({ method: 'GET', path: '/prices', query: { marketIds: ids.join(',') } })).body as { prices: Array<{ marketId: string; outcomes: unknown[] }> };
    assert.equal(calls() - before, 1);
    assert.deepEqual(r.prices.map((p) => p.marketId).sort(), [...ids].sort());
  });

  it('recent trades never show the partner user ids: an alias per trader, "you" for the viewer', async () => {
    const { client, handler } = setup(0, 'u-1');
    const m = (await handler({ method: 'GET', path: '/markets' })).body as { markets: Array<{ marketId: string; outcomes: Array<{ outcomeId: string }> }> };
    const market = m.markets[0]!;
    for (const u of ['u-1', 'secret-user-42']) {
      await client.users.create({ externalUserId: u });
      await client.users.allocate(u, { amountSats: 5000 });
      await client.trades.create({ externalUserId: u, marketId: market.marketId, outcomeId: market.outcomes[0]!.outcomeId, side: 'buy', amountSats: 1000 });
    }
    const r = (await handler({ method: 'GET', path: `/markets/${market.marketId}/trades` })).body as { trades: Array<Record<string, unknown>> };
    assert.equal(r.trades.length, 2);
    assert.ok(!JSON.stringify(r).includes('secret-user-42'));
    assert.ok(r.trades.every((t) => !('externalUserId' in t)));
    assert.deepEqual(r.trades.map((t) => t.trader === 'you').sort(), [false, true]);
    assert.match(String(r.trades.find((t) => t.trader !== 'you')!.trader), /^trader-[0-9a-f]{6}$/);
    // the live stream's trade shape, so the UI kit reads both the same way
    for (const t of r.trades) {
      assert.equal(typeof t.shares, 'number');
      assert.ok(typeof t.at === 'string' && !Number.isNaN(Date.parse(t.at as string)));
      assert.deepEqual(Object.keys(t).sort(), ['amountSats', 'at', 'outcomeId', 'price', 'shares', 'side', 'tradeId', 'trader']);
    }
  });

  it("the signed-in user's history: one row per move, signed, with its market", async () => {
    const { client, handler } = setup(0, 'u-1');
    const m = (await handler({ method: 'GET', path: '/markets' })).body as { markets: Array<{ marketId: string; outcomes: Array<{ outcomeId: string }> }> };
    await client.users.create({ externalUserId: 'u-1' });
    await client.users.allocate('u-1', { amountSats: 5000 });
    await client.trades.create({ externalUserId: 'u-1', marketId: m.markets[0]!.marketId, outcomeId: m.markets[0]!.outcomes[0]!.outcomeId, side: 'buy', amountSats: 1000 });
    const r = (await handler({ method: 'GET', path: '/me/transactions' })).body as { transactions: Array<Record<string, unknown>> };
    assert.deepEqual(r.transactions.map((t) => [t.type, t.amountSats, t.marketId === null ? null : 'market']), [
      ['BUY_SHARE', '-1000', 'market'],
      ['PARTNER_ALLOCATE', '5000', null],
    ]);
  });
});
