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
