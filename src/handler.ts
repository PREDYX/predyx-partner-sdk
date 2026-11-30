import { createHash } from 'node:crypto';
import type { PredyxClient } from './client.ts';
import { PredyxApiError } from './errors.ts';

/** A framework-neutral request: adapt from Express, Fastify, Next.js, etc. */
export interface HandlerRequest {
  method: string;
  /** Path under the mount point, e.g. "/markets/abc/prices" or "/me/positions". */
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  /** Whatever the partner's own session lives on (cookie, JWT...), for getUserId. */
  raw?: unknown;
}

export interface HandlerResponse {
  status: number;
  body: unknown;
}

export interface HandlerOptions {
  client: PredyxClient;
  /**
   * The signed-in user's id in the partner's system (the `externalUserId`), or null. The browser
   * never chooses which user it acts for: only this function does.
   */
  getUserId: (req: HandlerRequest) => string | null | Promise<string | null>;
  /** Off: the UI kit can read but not trade. Default on. */
  allowTrading?: boolean;
  /**
   * How long market reads (lists, markets, prices, charts, order books, recent trades) are served
   * from memory, in ms. Every visitor shares the partner's read limit at the bridge, so the same
   * read is sent once per window, and identical reads in flight are sent once. Default 2000;
   * 0 turns it off. Reads of the signed-in user are never cached. A trade, an order or a cancel
   * drops the cached reads of its market, so the next read after it is fresh.
   */
  cacheMs?: number;
}

const MARKET = /^[0-9a-f-]{36}$/i;

/**
 * Server handler for the UI kit (design §4.4). The browser talks to the partner's backend, never
 * to the bridge; this handler exposes a small, fixed set of operations and fills in the user from
 * the partner's own session. The API key stays on the server.
 *
 *   GET  /markets                      GET /markets/:id
 *   GET  /markets/:id/prices|chart|orderbook|trades
 *   GET  /markets/:id/quote?outcomeId=&amountSats=
 *   GET  /prices?marketIds=a,b,c       (up to 50 markets in one call)
 *   GET  /categories
 *   GET  /markets?status=&sort=&category=&type=&pricing=&q=&limit=&cursor=
 *   GET  /me                           GET /me/positions        GET /me/orders?marketId=
 *   GET  /me/orders?page=&limit=       (open orders in every market, paged: page, limit, total, hasMore)
 *   GET  /me/transactions              (order locks and releases carry lockedSats, orderId and the market when known)
 *   POST /trades                       POST /orders             DELETE /orders/:id
 */
export function createHandler(o: HandlerOptions): (req: HandlerRequest) => Promise<HandlerResponse> {
  const trading = o.allowTrading ?? true;
  const cacheMs = Math.max(0, o.cacheMs ?? 2000);
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  /** Market reads: one bridge call per key and window, shared by every visitor. */
  const shared = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (cacheMs === 0) return load();
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && now - hit.at < cacheMs) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: now, value });
    value.catch(() => cache.delete(key));
    if (cache.size > 5000) for (const [k, v] of cache) if (now - v.at >= cacheMs) cache.delete(k);
    return value;
  };
  /**
   * After a trade, an order or a cancel: drop the cached reads of that market (the market, its
   * prices, quotes, chart, order books, recent trades and any multi-market prices read that names
   * it), now and once more shortly after, because a trade is placed asynchronously and a read in
   * between can still see the market before it. Without a market id, every cached read goes.
   */
  const forget = (marketId: string | undefined) => {
    const drop = () => {
      if (!marketId) return cache.clear();
      for (const k of cache.keys()) if (k.includes(marketId) || k.startsWith('markets ')) cache.delete(k);
    };
    drop();
    if (cacheMs > 0) setTimeout(drop, Math.min(cacheMs, 1500)).unref?.();
  };
  return async (req) => {
    const method = req.method.toUpperCase();
    const parts = req.path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    const q = req.query ?? {};
    const idem = header(req, 'idempotency-key');
    const user = async () => {
      const id = await o.getUserId(req);
      if (!id) throw new HandlerError(401, { error: 'not_signed_in' });
      return id;
    };
    try {
      // Markets (read only, no user needed).
      if (method === 'GET' && parts[0] === 'markets') {
        if (parts.length === 1) {
          const lq = {
            status: pick(q.status, ['all', 'open', 'closed', 'resolved']),
            sort: pick(q.sort, ['newest', 'trending', 'volume', 'traders', 'ending']),
            category: q.category && /^[a-z0-9-]{1,40}$/.test(q.category) ? q.category : undefined,
            type: pick(q.type, ['binary', 'multiple']),
            pricing: pick(q.pricing, ['lmsr', 'clob', 'hybrid']),
            q: q.q ? q.q.slice(0, 100) : undefined,
            limit: num(q.limit),
            cursor: q.cursor,
          };
          return ok(await shared(`markets ${JSON.stringify(lq)}`, () => o.client.markets.list(lq)));
        }
        const id = parts[1] ?? '';
        if (!MARKET.test(id)) return { status: 404, body: { error: 'not_found' } };
        if (parts.length === 2) return ok(await shared(`market ${id}`, () => o.client.markets.get(id)));
        if (parts.length === 3 && parts[2] === 'prices') return ok(await shared(`prices ${id}`, () => o.client.markets.prices(id)));
        if (parts.length === 3 && parts[2] === 'chart') {
          const period = pick(q.period, ['15m', '1d', '1w', '1m', '1y', 'all']) ?? '1d';
          return ok(await shared(`chart ${id} ${period}`, () => o.client.markets.chart(id, period)));
        }
        if (parts.length === 3 && parts[2] === 'quote' && q.outcomeId) {
          const outcomeId = q.outcomeId;
          const side = q.side === 'sell' ? 'sell' : 'buy';
          const whole = (v: string | undefined) => (v !== undefined && /^[1-9]\d{0,12}$/.test(v) ? v : undefined);
          const amountSats = whole(q.amountSats);
          const shares = side === 'sell' ? whole(q.shares) : undefined;
          if (!!amountSats === !!shares) return { status: 400, body: { error: 'invalid_request', message: 'quote takes amountSats, or shares for a sell' } };
          return ok(
            await shared(`quote ${id} ${outcomeId} ${side} ${amountSats ?? ''} ${shares ?? ''}`, () =>
              o.client.markets.quote(id, { outcomeId, side, ...(amountSats ? { amountSats } : { shares: Number(shares) }) }),
            ),
          );
        }
        if (parts.length === 3 && parts[2] === 'orderbook' && q.outcomeId) {
          const outcomeId = q.outcomeId;
          return ok(await shared(`book ${id} ${outcomeId}`, () => o.client.markets.orderbook(id, outcomeId)));
        }
        if (parts.length === 3 && parts[2] === 'trades') {
          const limit = Math.min(Math.max(num(q.limit) ?? 30, 1), 100);
          const page = (await shared(`trades ${id} ${limit}`, () => o.client.markets.trades(id, { limit }))) as { trades?: Array<Record<string, unknown>>; nextCursor?: unknown };
          // Never the partner's user ids in a browser: a stable alias per user, "you" for the viewer.
          const me = await Promise.resolve(o.getUserId(req)).catch(() => null);
          return ok({ trades: (page.trades ?? []).map((t) => publicTrade(t, me)), nextCursor: page.nextCursor ?? null });
        }
      }
      if (method === 'GET' && parts.length === 1 && parts[0] === 'categories') return ok(await shared('categories', () => o.client.categories()));
      if (method === 'GET' && parts.length === 1 && parts[0] === 'prices') {
        const ids = [...new Set(String(q.marketIds ?? '').split(',').filter((x) => MARKET.test(x)))].sort().slice(0, 50);
        if (!ids.length) return ok({ prices: [] });
        return ok(await shared(`prices-many ${ids.join(',')}`, () => o.client.prices.many(ids)));
      }
      // The signed-in user.
      if (method === 'GET' && parts[0] === 'me') {
        const id = await user();
        if (parts.length === 1) return ok(await o.client.users.get(id));
        if (parts[1] === 'positions') return ok(await o.client.users.positions(id, { status: pick(q.status, ['open', 'closed', 'resoluted', 'exited', 'all']), page: num(q.page), limit: num(q.limit) }));
        if (parts[1] === 'orders' && q.marketId) return ok(await o.client.users.orders(id, q.marketId));
        // open orders in every market, paged
        if (parts[1] === 'orders') return ok(await o.client.users.orders(id, undefined, { page: num(q.page), limit: num(q.limit) }));
        if (parts[1] === 'transactions') {
          const page = (await o.client.users.transactions(id, { limit: num(q.limit), cursor: q.cursor })) as { entries?: Array<Record<string, unknown>>; nextCursor?: unknown };
          const rows = (page.entries ?? []).map(userTransaction);
          await fillOrderMarkets(rows, (p) => o.client.users.orders(id, undefined, { page: p, limit: 50 }) as Promise<{ orders?: Array<Record<string, unknown>>; hasMore?: boolean }>);
          return ok({ transactions: rows, nextCursor: page.nextCursor ?? null });
        }
      }
      if (trading && method === 'POST' && parts.length === 1 && (parts[0] === 'trades' || parts[0] === 'orders')) {
        const id = await user();
        const body = { ...(isObject(req.body) ? req.body : {}), externalUserId: id };
        const rawMarket = (body as Record<string, unknown>).marketId;
        const marketId = typeof rawMarket === 'string' && MARKET.test(rawMarket) ? rawMarket : undefined;
        try {
          return ok(parts[0] === 'trades' ? await o.client.trades.create(body as never, { idempotencyKey: idem }) : await o.client.orders.create(body as never, { idempotencyKey: idem }), 202);
        } finally {
          forget(marketId);
        }
      }
      if (trading && method === 'DELETE' && parts.length === 2 && parts[0] === 'orders') {
        // The UI kit sends the order's market as ?marketId=; without it every cached read goes.
        const marketId = q.marketId && MARKET.test(q.marketId) ? q.marketId : undefined;
        try {
          return ok(await o.client.orders.cancel(parts[1] ?? '', await user()));
        } finally {
          forget(marketId);
        }
      }
      return { status: 404, body: { error: 'not_found' } };
    } catch (err) {
      if (err instanceof HandlerError) return { status: err.status, body: err.body };
      if (err instanceof PredyxApiError) {
        // The browser sees the code and message, never our internal ids or headers.
        return { status: err.status, body: { error: err.code ?? 'error', message: (err.body as { message?: unknown })?.message ?? null } };
      }
      return { status: 502, body: { error: 'upstream_unavailable' } };
    }
  };
}

class HandlerError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(String(status));
    this.status = status;
    this.body = body;
  }
}

const ok = (body: unknown, status = 200): HandlerResponse => ({ status, body });

/** Sats breakdown fields of a trade passed to the browser as they come (strings of whole sats). */
const TRADE_SATS = ['stakeSats', 'costSats', 'feeSats', 'remainderSats', 'refundSats', 'proceedsSats', 'grossSats'] as const;

/**
 * A recent trade for the browser, in the same shape as the live stream's `trade` event (the UI
 * kit reads both): `at`, numeric whole `shares`, and the trader as a stable alias, never the
 * partner's user id ("you" for the signed-in user). `amountSats` is what the user paid (buy) or
 * received (sell); the breakdown fields follow when the bridge sends them.
 */
function publicTrade(t: Record<string, unknown>, me: string | null): Record<string, unknown> {
  const user = typeof t.externalUserId === 'string' ? t.externalUserId : null;
  const trader = user === null ? null : user === me ? 'you' : `trader-${createHash('sha256').update(user).digest('hex').slice(0, 6)}`;
  const shares = t.shares === null || t.shares === undefined || !Number.isFinite(Number(t.shares)) ? null : Math.floor(Number(t.shares) + 1e-9);
  const out: Record<string, unknown> = { tradeId: t.tradeId, side: t.side, outcomeId: t.outcomeId ?? null, shares, price: t.price ?? null, amountSats: t.amountSats ?? null, trader, at: t.createdAt ?? null };
  for (const k of TRADE_SATS) if (typeof t[k] === 'string' && /^\d+$/.test(t[k] as string)) out[k] = t[k];
  return out;
}

/**
 * One statement entry as a row of the signed-in user's history: what it did to the user's
 * balance (credits minus debits of the user's legs, signed), its type, market and time. A buy
 * also carries `stakeSats` (what it took from the balance) and `feeSats` (the platform fee leg);
 * `stakeSats`, `costSats` and `feeSats` sent by the bridge on the entry are passed as they are.
 * An order lock or release (LIMIT_LOCK, LIMIT_UNLOCK, STOP_ESCROW_*) carries `lockedSats`, the
 * amount moved between available and locked, and `orderId` / `marketId` when the bridge sends
 * them on the entry (`orderId`, or `referenceType` naming an order with `referenceId`; `marketId`).
 */
function userTransaction(e: Record<string, unknown>): Record<string, unknown> {
  const legs = Array.isArray(e.legs) ? (e.legs as Array<Record<string, unknown>>) : [];
  let net = 0n;
  let debited = 0n;
  let fee = 0n;
  let marketId: string | null = null;
  for (const l of legs) {
    if (l.account === 'market' && typeof l.marketId === 'string') marketId = l.marketId;
    if (!/^\d+$/.test(String(l.amountSats ?? ''))) continue;
    const sats = BigInt(String(l.amountSats));
    if (l.account === 'treasury' && l.direction === 'CREDIT') fee += sats;
    if (l.account !== 'user') continue;
    net += (l.direction === 'CREDIT' ? 1n : -1n) * sats;
    if (l.direction === 'DEBIT') debited += sats;
  }
  if (!marketId && typeof e.marketId === 'string' && e.marketId) marketId = e.marketId;
  const row: Record<string, unknown> = { transactionId: e.transactionId ?? null, type: e.type ?? 'UNKNOWN', amountSats: net.toString(), marketId, createdAt: e.postedAt ?? null };
  if (e.type === 'BUY_SHARE' || e.type === 'LIMIT_FILL_SETTLE') {
    row.stakeSats = debited.toString();
    row.feeSats = fee.toString();
  }
  // A lock or release moves money between the user's own available and locked accounts: the
  // balance change is 0, the amount moved is what one side debited.
  if (typeof e.type === 'string' && LOCK_TYPES.has(e.type)) row.lockedSats = debited.toString();
  const orderId = typeof e.orderId === 'string' ? e.orderId : typeof e.referenceId === 'string' && /order/i.test(String(e.referenceType ?? '')) ? e.referenceId : null;
  if (orderId) row.orderId = orderId;
  for (const k of ['stakeSats', 'costSats', 'feeSats', 'lockedSats'] as const) if (typeof e[k] === 'string' && /^\d+$/.test(e[k] as string)) row[k] = e[k];
  return row;
}

const LOCK_TYPES = new Set(['LIMIT_LOCK', 'LIMIT_UNLOCK', 'STOP_ESCROW_LOCK', 'STOP_ESCROW_UNLOCK']);

/**
 * Rows that name their order but not its market (an order lock or release has no market leg):
 * the market comes from another row of the same order on the page, else from the user's open
 * orders in every market, read once for the whole page (paged, up to 4 pages), never per row.
 */
async function fillOrderMarkets(
  rows: Array<Record<string, unknown>>,
  openOrders: (page: number) => Promise<{ orders?: Array<Record<string, unknown>>; hasMore?: boolean }>,
): Promise<void> {
  const known = new Map<string, string>();
  for (const r of rows) if (typeof r.orderId === 'string' && typeof r.marketId === 'string') known.set(r.orderId, r.marketId);
  const missing = () => rows.filter((r) => !r.marketId && typeof r.orderId === 'string' && !known.has(r.orderId));
  if (missing().length) {
    try {
      for (let p = 1; p <= 4 && missing().length; p++) {
        const page = await openOrders(p);
        for (const o of page.orders ?? []) if (typeof o.orderId === 'string' && typeof o.marketId === 'string') known.set(o.orderId, o.marketId);
        if (!page.hasMore) break;
      }
    } catch {
      // the rows stay without a market
    }
  }
  for (const r of rows) if (!r.marketId && typeof r.orderId === 'string' && known.has(r.orderId)) r.marketId = known.get(r.orderId)!;
}
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v?: string) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
function pick<T extends string>(v: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.includes(v as T) ? (v as T) : undefined;
}
function header(req: HandlerRequest, name: string): string | undefined {
  const v = req.headers?.[name] ?? req.headers?.[name.toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  return s && /^[A-Za-z0-9._:-]{8,128}$/.test(s) ? s : undefined;
}

/** The parts of a Node / Express / Connect request the middleware reads. */
export interface NodeLikeRequest {
  method?: string;
  /** Path and query under the mount point (Express and Connect strip the mount path here). */
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  /** Set by a body parser such as express.json(); otherwise the middleware reads the stream. */
  body?: unknown;
  on?(event: string, listener: (...args: any[]) => void): unknown;
}

/** The parts of a Node / Express / Connect response the middleware writes. */
export interface NodeLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(chunk?: string): unknown;
  headersSent?: boolean;
}

export interface ExpressHandlerOptions<Req extends NodeLikeRequest = any> {
  client: PredyxClient;
  /** Gets the framework's own request, e.g. `(req) => req.session.userId`. */
  getUserId: (req: Req) => string | null | undefined | Promise<string | null | undefined>;
  allowTrading?: boolean;
  /**
   * Prefix to strip from `req.url` when the middleware is not mounted with `app.use(path, ...)`,
   * e.g. `app.all('/predyx/*', mw)` with `stripPrefix: '/predyx'`.
   */
  stripPrefix?: string;
  /** Largest JSON body read when no body parser ran. Default 16 KiB. */
  maxBodyBytes?: number;
  /** As in createHandler: how long shared market reads are served from memory, in ms. Default 2000; 0 = off. */
  cacheMs?: number;
}

export type Middleware<Req extends NodeLikeRequest = any> = (req: Req, res: NodeLikeResponse, next?: (err?: unknown) => void) => Promise<void>;

/**
 * Express / Connect style middleware around createHandler, with no dependency on Express:
 *
 *   app.use('/predyx', expressHandler({ client: predyx, getUserId: (req) => req.session.userId }));
 *   // or: app.use('/predyx', predyx.handler({ getUserId: (req) => req.session.userId }));
 *
 * Works with express.json() before it or without any body parser. Every answer is JSON; routes
 * outside the fixed list get 404. Only unexpected failures go to `next(err)`.
 */
export function expressHandler<Req extends NodeLikeRequest = any>(o: ExpressHandlerOptions<Req>): Middleware<Req> {
  const handle = createHandler({
    client: o.client,
    allowTrading: o.allowTrading,
    ...(o.cacheMs === undefined ? {} : { cacheMs: o.cacheMs }),
    getUserId: async (hr) => (await o.getUserId(hr.raw as Req)) ?? null,
  });
  const maxBody = o.maxBodyBytes ?? 16 * 1024;
  const prefix = o.stripPrefix?.replace(/\/+$/, '');
  return async (req, res, next) => {
    try {
      let url = req.url ?? '/';
      if (prefix && (url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`))) url = url.slice(prefix.length) || '/';
      const q = url.indexOf('?');
      const path = q === -1 ? url : url.slice(0, q);
      const query: Record<string, string> = {};
      // First value wins for repeated parameters.
      for (const [k, v] of new URLSearchParams(q === -1 ? '' : url.slice(q + 1))) if (!(k in query)) query[k] = v;
      const method = (req.method ?? 'GET').toUpperCase();
      let body: unknown = req.body;
      if (body === undefined && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
        const read = await readJson(req, maxBody);
        if (!read.ok) return send(res, read.status, { error: read.error });
        body = read.body;
      }
      const r = await handle({ method, path, query, body, headers: req.headers, raw: req });
      send(res, r.status, r.body);
    } catch (err) {
      if (next) next(err);
      else if (!res.headersSent) send(res, 500, { error: 'internal_error' });
    }
  };
}

function send(res: NodeLikeResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body ?? null));
}

type ReadResult = { ok: true; body: unknown } | { ok: false; status: number; error: string };

function readJson(req: NodeLikeRequest, max: number): Promise<ReadResult> {
  return new Promise((resolve) => {
    if (!req.on) return resolve({ ok: true, body: undefined });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: ReadResult) => {
      if (!done) {
        done = true;
        resolve(r);
      }
    };
    req.on('data', (c: Buffer | string) => {
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      size += b.length;
      if (size > max) return finish({ ok: false, status: 413, error: 'body_too_large' });
      chunks.push(b);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish({ ok: true, body: undefined });
      try {
        finish({ ok: true, body: JSON.parse(text) });
      } catch {
        finish({ ok: false, status: 400, error: 'invalid_json' });
      }
    });
    req.on('error', () => finish({ ok: false, status: 400, error: 'bad_request' }));
  });
}
