import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestBridge, generateKeyPair, PredyxApiError, PredyxClient } from '../src/index.ts';

describe('test mode', () => {
  it('runs a whole partner flow in memory through the real client', async () => {
    const bridge = createTestBridge({ treasurySats: 1_000_000n });
    const keys = generateKeyPair();
    const client = new PredyxClient({ keyId: 'pk_0123456789abcdef01234567', privateKey: keys.privateKeyPem, fetch: bridge.fetch });
    await client.users.create({ externalUserId: 'alice' });
    await client.users.allocate('alice', { amountSats: 20_000 }, { idempotencyKey: 'idem-alloc-01' });
    const replay = await client.users.allocate('alice', { amountSats: 20_000 }, { idempotencyKey: 'idem-alloc-01' });
    assert.equal(replay.idempotentReplay, true);
    await assert.rejects(client.users.allocate('alice', { amountSats: 1 }, { idempotencyKey: 'idem-alloc-01' }), (e: unknown) => e instanceof PredyxApiError && e.code === 'IDEMPOTENCY_KEY_REUSED');
    await assert.rejects(client.users.allocate('alice', { amountSats: 600_000 }), (e: unknown) => e instanceof PredyxApiError && e.isLimit);
    const m = await client.markets.create({ title: 'Rain?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 5000 });
    await client.trades.create({ externalUserId: 'alice', marketId: m.marketId, outcomeId: m.outcomes[0]!.outcomeId, side: 'buy', amountSats: 1000 });
    assert.equal((await client.balance()).availableSats, '980000');
    const types = [];
    for await (const e of client.events.iterate()) types.push(e.type);
    assert.deepEqual(types, ['balance.allocated', 'trade.filled']);
    bridge.freezeUser('alice');
    await assert.rejects(client.trades.create({ externalUserId: 'alice', marketId: m.marketId, outcomeId: m.outcomes[0]!.outcomeId, side: 'buy', amountSats: 10 }), (e: unknown) => e instanceof PredyxApiError && e.code === 'SUB_USER_FROZEN');
  });

  it('market states: pause blocks trading, resolve pays the winners, void refunds; open orders page', async () => {
    const bridge = createTestBridge({ sampleMarkets: false });
    const client = new PredyxClient({ keyId: 'pk_000000000000000000000002', privateKey: generateKeyPair().privateKeyPem, fetch: bridge.fetch, retries: 0 });
    await client.users.create({ externalUserId: 'alice' });
    await client.users.allocate('alice', { amountSats: 10_000 });
    const a = await client.markets.create({ title: 'A?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 5000 });
    const b = await client.markets.create({ title: 'B?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 5000 });
    const yes = a.outcomes[0]!.outcomeId;
    await client.trades.create({ externalUserId: 'alice', marketId: a.marketId, outcomeId: yes, side: 'buy', amountSats: 1000 });
    await client.trades.create({ externalUserId: 'alice', marketId: b.marketId, outcomeId: b.outcomes[0]!.outcomeId, side: 'buy', amountSats: 500 });
    await client.markets.pause(a.marketId);
    await assert.rejects(client.trades.create({ externalUserId: 'alice', marketId: a.marketId, outcomeId: yes, side: 'buy', amountSats: 10 }), (e: unknown) => e instanceof PredyxApiError && e.code === 'MARKET_NOT_OPEN');
    await client.markets.resume(a.marketId);
    const won = await client.markets.resolve(a.marketId, yes);
    assert.equal(won.status, 'resolved');
    assert.equal(won.winningOutcomeId, yes);
    const voided = await client.markets.void(b.marketId);
    assert.equal(voided.winningOutcomeId, null);
    assert.equal(voided.status, 'voided');
    // 2000 shares at 0.5: 2000 - 0.20% (4) - 1 = 1995; the void refunds the 500 stake
    assert.equal((await client.users.get('alice')).availableSats, String(10_000 - 1500 + 1995 + 500));
    const pos = (await client.users.positions('alice')).positions as Array<{ marketId: string; winner: boolean | null }>;
    assert.equal(pos.find((p) => p.marketId === a.marketId)?.winner, true);
    const page = (await client.users.orders('alice', undefined, { page: 1, limit: 50 })) as { hasMore?: boolean; page?: number };
    assert.equal(page.page, 1);
    assert.equal(page.hasMore, false);
  });

  it('createMany: one row per user; existing users come back with created=false', async () => {
    const bridge = createTestBridge();
    const client = new PredyxClient({ keyId: 'pk_000000000000000000000001', privateKey: generateKeyPair().privateKeyPem, fetch: bridge.fetch, retries: 0 });
    await client.users.create({ externalUserId: 'bob' });
    const r = await client.users.createMany([{ externalUserId: 'alice', displayName: 'Alice' }, { externalUserId: 'bob' }]);
    assert.equal(r.created, 1);
    assert.deepEqual(r.users.map((u) => [u.externalUserId, u.ok && u.created]), [['alice', true], ['bob', false]]);
    await assert.rejects(client.users.createMany([{ externalUserId: 'x' }, { externalUserId: 'x' }]), (e: unknown) => e instanceof PredyxApiError && e.status === 400);
    await assert.rejects(client.users.createMany([]), (e: unknown) => e instanceof PredyxApiError && e.status === 400);
  });
});
