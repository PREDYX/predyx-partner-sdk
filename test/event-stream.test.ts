import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateKeyPair, openEventStream, PredyxClient, type PartnerEvent } from '../src/index.ts';

const KEY_ID = 'pk_0123456789abcdef01234567';
const keys = generateKeyPair();
const ev = (c: number): PartnerEvent => ({ eventId: `e${c}`, cursor: String(c), type: 'trade.filled', occurredAt: '', data: {} });

/** A stand-in for socket.io-client: records handshakes, lets the test drive events. */
function fakeIo() {
  const sockets: Array<{ url: string; opts: Record<string, any>; handlers: Record<string, (...a: any[]) => void>; emit: (e: string, ...a: any[]) => void }> = [];
  const io = (url: string, opts: Record<string, unknown>) => {
    const s = {
      url,
      opts: opts as Record<string, any>,
      handlers: {} as Record<string, (...a: any[]) => void>,
      on(e: string, fn: (...a: any[]) => void) {
        s.handlers[e] = fn;
        return s;
      },
      disconnect() {
        s.handlers.disconnect?.();
      },
      emit(e: string, ...a: any[]) {
        s.handlers[e]?.(...a);
      },
    };
    sockets.push(s);
    return s;
  };
  return { io, sockets };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('openEventStream', () => {
  it('signs each handshake, fills the gap from /v1/events after every (re)connect, delivers in order once', async () => {
    // The feed: events 1..6. The stream delivers some of them live.
    const feed = [1, 2, 3, 4, 5, 6].map(ev);
    let visible = 3;
    const f = (async (url: string) => {
      const after = Number(new URL(url).searchParams.get('after') ?? '0');
      const events = feed.slice(0, visible).filter((e) => Number(e.cursor) > after);
      return new Response(JSON.stringify({ events, nextCursor: events.at(-1)?.cursor ?? String(after), hasMore: false }), { status: 200 });
    }) as typeof fetch;
    const client = new PredyxClient({ keyId: KEY_ID, privateKey: keys.privateKeyPem, fetch: f });
    const { io, sockets } = fakeIo();
    const got: string[] = [];
    const stream = openEventStream({ client, keyId: KEY_ID, privateKey: keys.privateKeyPem, io, after: '1', reconnectMs: 5, onEvent: (e) => void got.push(e.cursor) });

    const first = sockets[0]!;
    assert.equal(first.url, 'https://bridge.predyx.com/partner-events');
    assert.equal(first.opts.path, '/v1/events/stream/');
    assert.deepEqual(first.opts.transports, ['websocket']);
    assert.equal(first.opts.reconnection, false);
    assert.equal(first.opts.extraHeaders['x-predyx-key-id'], KEY_ID);

    first.emit('ready');
    await settle();
    assert.deepEqual(got, ['2', '3']); // gap after the stored cursor (1)
    first.emit('event', ev(3)); // already delivered: skipped
    first.emit('event', ev(4));
    await settle();
    assert.deepEqual(got, ['2', '3', '4']);

    // Dropped (e.g. slow consumer); 5 and 6 happen while disconnected.
    visible = 6;
    first.emit('disconnect');
    await settle();
    const second = sockets[1]!;
    assert.ok(second, 'reconnected');
    assert.notEqual(second.opts.extraHeaders['x-predyx-nonce'], first.opts.extraHeaders['x-predyx-nonce']);
    second.emit('ready');
    await settle();
    assert.deepEqual(got, ['2', '3', '4', '5', '6']);
    assert.equal(stream.cursor, '6');
    stream.close();
    await settle();
    assert.equal(sockets.length, 2, 'no reconnect after close');
  });
});
