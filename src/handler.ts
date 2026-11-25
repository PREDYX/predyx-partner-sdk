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
}

const MARKET = /^[0-9a-f-]{36}$/i;

/**
 * Server handler for the UI kit (design §4.4). The browser talks to the partner's backend, never
 * to the bridge; this handler exposes a small, fixed set of operations and fills in the user from
 * the partner's own session. The API key stays on the server.
 *
 *   GET  /markets                      GET /markets/:id
 *   GET  /markets/:id/prices|chart|orderbook
 *   GET  /me                           GET /me/positions        GET /me/orders?marketId=
 *   POST /trades                       POST /orders             DELETE /orders/:id
 */
export function createHandler(o: HandlerOptions): (req: HandlerRequest) => Promise<HandlerResponse> {
  const trading = o.allowTrading ?? true;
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
        if (parts.length === 1) return ok(await o.client.markets.list({ status: pick(q.status, ['all', 'open', 'resolved']), limit: num(q.limit), cursor: q.cursor }));
        const id = parts[1] ?? '';
        if (!MARKET.test(id)) return { status: 404, body: { error: 'not_found' } };
        if (parts.length === 2) return ok(await o.client.markets.get(id));
        if (parts.length === 3 && parts[2] === 'prices') return ok(await o.client.markets.prices(id));
        if (parts.length === 3 && parts[2] === 'chart') return ok(await o.client.markets.chart(id, pick(q.period, ['15m', '1d', '1w', '1m', '1y', 'all']) ?? '1d'));
        if (parts.length === 3 && parts[2] === 'orderbook' && q.outcomeId) return ok(await o.client.markets.orderbook(id, q.outcomeId));
      }
      // The signed-in user.
      if (method === 'GET' && parts[0] === 'me') {
        const id = await user();
        if (parts.length === 1) return ok(await o.client.users.get(id));
        if (parts[1] === 'positions') return ok(await o.client.users.positions(id, { status: pick(q.status, ['open', 'closed', 'resoluted', 'exited', 'all']), page: num(q.page), limit: num(q.limit) }));
        if (parts[1] === 'orders' && q.marketId) return ok(await o.client.users.orders(id, q.marketId));
      }
      if (trading && method === 'POST' && parts.length === 1 && (parts[0] === 'trades' || parts[0] === 'orders')) {
        const id = await user();
        const body = { ...(isObject(req.body) ? req.body : {}), externalUserId: id };
        return ok(parts[0] === 'trades' ? await o.client.trades.create(body as never, { idempotencyKey: idem }) : await o.client.orders.create(body as never, { idempotencyKey: idem }), 202);
      }
      if (trading && method === 'DELETE' && parts.length === 2 && parts[0] === 'orders') {
        return ok(await o.client.orders.cancel(parts[1] ?? '', await user()));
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
