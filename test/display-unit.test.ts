import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DisplayUnit } from '../src/index.ts';

describe('DisplayUnit', () => {
  it('fixed rate: unit -> sats rounds down, sats -> unit rounds down, display record for the statement', async () => {
    const mana = new DisplayUnit({ code: 'mana', satsPerUnit: 10 });
    assert.deepEqual(await mana.toSats(100), { amountSats: '1000', display: { unit: 'MANA', amount: '100', satsPerUnit: '10' } });
    assert.equal((await mana.toSats('0.15')).amountSats, '1');
    assert.equal(await mana.fromSats(1009), '100');
  });

  it('a moving rate from the partner is cached, exact with decimals, and never floating-point', async () => {
    let clock = 0;
    let calls = 0;
    const usd = new DisplayUnit({ code: 'USD', decimals: 2, satsPerUnit: async () => (calls++, '1052.631578947368'), now: () => clock, cacheMs: 1000 });
    const { amountSats, display } = await usd.toSats('19.99');
    assert.equal(amountSats, '21042'); // 19.99 * 1052.631578947368 = 21042.105... -> 21042
    assert.deepEqual(display, { unit: 'USD', amount: '19.99', satsPerUnit: '1052.631578947368' });
    assert.equal(await usd.fromSats(21042), '19.98'); // 19.989... rounded down
    assert.equal(await usd.fromSats(100), '0.09');
    clock = 500;
    await usd.rate();
    assert.equal(calls, 1);
    clock = 1500;
    await usd.rate();
    assert.equal(calls, 2);
  });

  it('refuses bad codes, zero or negative rates and malformed amounts', async () => {
    assert.throws(() => new DisplayUnit({ code: 'too-long-code', satsPerUnit: 1 }));
    assert.throws(() => new DisplayUnit({ code: 'X', satsPerUnit: 0 }));
    assert.throws(() => new DisplayUnit({ code: 'X', satsPerUnit: -1 }));
    const x = new DisplayUnit({ code: 'X', satsPerUnit: 1 });
    await assert.rejects(x.toSats('1e3'));
    await assert.rejects(x.toSats('-5'));
  });
});
