import type { KeyObject } from 'node:crypto';
import type { PredyxClient } from './client.ts';
import { signRequest, toPrivateKey } from './signing.ts';
import type { PartnerEvent } from './types.ts';

/** The socket.io-client `io` function (a peer dependency; pass it in). */
export type IoFactory = (url: string, opts: Record<string, unknown>) => {
  on(event: string, fn: (...args: any[]) => void): unknown;
  disconnect(): unknown;
};

export interface EventStreamOptions {
  client: PredyxClient;
  keyId: string;
  privateKey: KeyObject | string;
  io: IoFactory;
  /** Last cursor already handled; events after it are delivered first (from GET /v1/events). */
  after?: string;
  onEvent: (event: PartnerEvent) => void | Promise<void>;
  onError?: (err: unknown) => void;
  baseUrl?: string;
  /** Reconnect delay, doubling up to 30 s. Default 1 s. */
  reconnectMs?: number;
}

export interface EventStream {
  close(): void;
  /** The last cursor delivered to onEvent. */
  readonly cursor: string;
}

const STREAM_PATH = '/v1/events/stream/';

/**
 * Live partner events (bridge /v1/events/stream/). Each connection is a freshly signed
 * websocket handshake, so socket.io's own reconnect is off and this loop reconnects.
 * Nothing is lost on a drop or a slow-consumer cut: after every (re)connect the gap is read
 * from GET /v1/events?after=<cursor>; events already delivered are skipped by cursor.
 * Events reach onEvent in cursor order, one at a time.
 */
export function openEventStream(o: EventStreamOptions): EventStream {
  const privateKey = toPrivateKey(o.privateKey);
  const base = (o.baseUrl ?? 'https://bridge.predyx.com').replace(/\/$/, '');
  let cursor = o.after ?? '0';
  let closed = false;
  let socket: ReturnType<IoFactory> | null = null;
  let delay = o.reconnectMs ?? 1_000;
  let queue: Promise<void> = Promise.resolve();
  const pending: PartnerEvent[] = [];
  let catchingUp = false;

  const deliver = (e: PartnerEvent) => {
    queue = queue.then(async () => {
      if (BigInt(e.cursor) <= BigInt(cursor)) return;
      await o.onEvent(e);
      cursor = e.cursor;
    }).catch((err) => o.onError?.(err));
    return queue;
  };

  const catchUp = async () => {
    catchingUp = true;
    try {
      for await (const e of o.client.events.iterate({ after: cursor })) await deliver(e);
    } finally {
      catchingUp = false;
      // Live events that arrived while the gap was read, in order.
      pending.sort((a, b) => (BigInt(a.cursor) < BigInt(b.cursor) ? -1 : 1));
      for (const e of pending.splice(0)) await deliver(e);
    }
  };

  const connect = () => {
    if (closed) return;
    const pathAndQuery = `${STREAM_PATH}?EIO=4&transport=websocket`;
    const headers = signRequest({ keyId: o.keyId, privateKey, method: 'GET', pathAndQuery, body: '' });
    socket = o.io(`${base}/partner-events`, {
      path: STREAM_PATH,
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: headers,
    });
    socket.on('ready', () => {
      delay = o.reconnectMs ?? 1_000;
      catchUp().catch((err) => o.onError?.(err));
    });
    socket.on('event', (e: PartnerEvent) => {
      if (catchingUp) pending.push(e);
      else void deliver(e);
    });
    socket.on('stream.error', (err: unknown) => o.onError?.(err));
    socket.on('connect_error', (err: unknown) => {
      o.onError?.(err);
      retry();
    });
    socket.on('disconnect', () => retry());
  };

  const retry = () => {
    socket = null;
    if (closed) return;
    const wait = delay;
    delay = Math.min(30_000, delay * 2);
    setTimeout(connect, wait).unref?.();
  };

  connect();
  return {
    close() {
      closed = true;
      socket?.disconnect();
    },
    get cursor() {
      return cursor;
    },
  };
}
