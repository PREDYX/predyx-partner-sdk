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
    // the live stream's trade shape, so the UI kit reads both the same way, plus the sats breakdown
    for (const t of r.trades) {
      assert.equal(typeof t.shares, 'number');
      assert.ok(Number.isInteger(t.shares));
      assert.ok(typeof t.at === 'string' && !Number.isNaN(Date.parse(t.at as string)));
      assert.deepEqual(Object.keys(t).sort(), ['amountSats', 'at', 'costSats', 'feeSats', 'outcomeId', 'price', 'refundSats', 'remainderSats', 'shares', 'side', 'stakeSats', 'tradeId', 'trader']);
      assert.equal(t.stakeSats, '1000');
      assert.equal(BigInt(t.costSats as string) + BigInt(t.feeSats as string) + BigInt(t.remainderSats as string), 1000n);
    }
  });

  it('a trade, an order or a cancel drops the cached reads of its market', async () => {
    const { client, handler, calls } = setup(60_000, 'u-1');
    const m = (await handler({ method: 'GET', path: '/markets' })).body as { markets: Array<{ marketId: string; outcomes: Array<{ outcomeId: string }> }> };
    const [a, b] = [m.markets[0]!, m.markets[1]!];
    await client.users.create({ externalUserId: 'u-1' });
    await client.users.allocate('u-1', { amountSats: 5000 });
    const read = (id: string) => handler({ method: 'GET', path: `/markets/${id}/prices` });
    await read(a.marketId);
    await read(b.marketId);
    let before = calls();
    await read(a.marketId);
    assert.equal(calls() - before, 0, 'cached');
    const t = await handler({ method: 'POST', path: '/trades', body: { marketId: a.marketId, outcomeId: a.outcomes[0]!.outcomeId, side: 'buy', amountSats: 1000 } });
    assert.equal(t.status, 202);
    before = calls();
    await read(a.marketId);
    await read(b.marketId);
    assert.equal(calls() - before, 1, 'only the traded market is read again');
    before = calls();
    await handler({ method: 'DELETE', path: '/orders/00000000-0000-4000-8000-000000000000', query: { marketId: b.marketId } });
    await read(b.marketId);
    await read(a.marketId);
    assert.equal(calls() - before - 1, 1, 'the cancel (one call) and a fresh read of its market');
  });

  it("the signed-in user's history: a buy carries its stake and fee", async () => {
    const { client, handler } = setup(0, 'u-1');
    const m = (await handler({ method: 'GET', path: '/markets' })).body as { markets: Array<{ marketId: string; outcomes: Array<{ outcomeId: string }> }> };
    await client.users.create({ externalUserId: 'u-1' });
    await client.users.allocate('u-1', { amountSats: 5000 });
    await client.trades.create({ externalUserId: 'u-1', marketId: m.markets[0]!.marketId, outcomeId: m.markets[0]!.outcomes[0]!.outcomeId, side: 'buy', amountSats: 1000 });
    const r = (await handler({ method: 'GET', path: '/me/transactions' })).body as { transactions: Array<Record<string, unknown>> };
    assert.deepEqual([r.transactions[0]!.stakeSats, r.transactions[0]!.feeSats], ['1000', '0']);
    assert.equal(r.transactions[1]!.stakeSats, undefined);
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

describe('UI kit handler: order locks and releases', () => {
  const M1 = '11111111-1111-4111-8111-111111111111';
  const M2 = '22222222-2222-4222-8222-222222222222';
  const userLegs = (sats: string) => [
    { account: 'user', externalUserId: 'u-1', direction: 'CREDIT', amountSats: sats },
    { account: 'user', externalUserId: 'u-1', direction: 'DEBIT', amountSats: sats },
  ];
  const fake = (entries: unknown[], orders: unknown[]) => {
    const seen: string[] = [];
    const f = (async (url: string) => {
      const u = new URL(url);
      seen.push(u.pathname + u.search);
      const body = u.pathname.endsWith('/transactions')
        ? { entries, nextCursor: null }
        : u.pathname.endsWith('/orders')
          ? { orders, page: Number(u.searchParams.get('page') ?? 1), limit: 50, total: orders.length, hasMore: false }
          : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const client = new PredyxClient({ keyId: 'pk_0123456789abcdef01234567', privateKey: generateKeyPair().privateKeyPem, fetch: f, retries: 0 });
    return { handler: createHandler({ client, getUserId: () => 'u-1' }), seen };
  };

  it('a lock shows the locked amount, not 0, and a bridge that sends nothing more leaves the market empty without extra reads', async () => {
    const { handler, seen } = fake([{ transactionId: 't1', type: 'LIMIT_LOCK', postedAt: '2026-11-30T01:25:46.812Z', idempotencyKey: null, legs: userLegs('102'), display: null }], []);
    const r = (await handler({ method: 'GET', path: '/me/transactions' })).body as { transactions: Array<Record<string, unknown>> };
    assert.deepEqual([r.transactions[0]!.amountSats, r.transactions[0]!.lockedSats, r.transactions[0]!.marketId], ['0', '102', null]);
    assert.equal(seen.length, 1, 'no orders read when no row names an order');
  });

  it('rows that name their order get its market: from the page, else from one paged read of open orders', async () => {
    const { handler, seen } = fake(
      [
        { transactionId: 't3', type: 'LIMIT_UNLOCK', postedAt: '2026-11-30T01:27:00Z', referenceType: 'limit_order', referenceId: 'o-1', legs: userLegs('50') },
        { transactionId: 't2', type: 'LIMIT_LOCK', postedAt: '2026-11-30T01:26:00Z', orderId: 'o-1', marketId: M1, legs: userLegs('50') },
        { transactionId: 't1', type: 'LIMIT_LOCK', postedAt: '2026-11-30T01:25:00Z', orderId: 'o-2', legs: userLegs('80') },
        { transactionId: 't0', type: 'STOP_ESCROW_LOCK', postedAt: '2026-11-30T01:24:00Z', orderId: 'o-3', legs: userLegs('90') },
      ],
      [
        { orderId: 'o-2', marketId: M2 },
        { orderId: 'o-9', marketId: M1 },
      ],
    );
    const r = (await handler({ method: 'GET', path: '/me/transactions' })).body as { transactions: Array<Record<string, unknown>> };
    assert.deepEqual(
      r.transactions.map((t) => [t.orderId, t.marketId, t.lockedSats]),
      [
        ['o-1', M1, '50'],
        ['o-1', M1, '50'],
        ['o-2', M2, '80'],
        ['o-3', null, '90'],
      ],
    );
    assert.equal(seen.filter((s) => s.includes('/orders')).length, 1, 'one orders read for the whole page');
  });

  it('open orders in every market, paged, without marketId', async () => {
    const { handler, seen } = fake([], [{ orderId: 'o-1', marketId: M1 }]);
    const r = (await handler({ method: 'GET', path: '/me/orders', query: { page: '2', limit: '50' } })).body as { page: number; orders: unknown[] };
    assert.equal(r.page, 2);
    assert.match(seen[0]!, /\/v1\/users\/u-1\/orders\?(?=.*page=2)(?=.*limit=50)/);
    assert.doesNotMatch(seen[0]!, /marketId/);
  });
});
