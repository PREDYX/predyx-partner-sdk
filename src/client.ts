import { randomUUID, type KeyObject } from 'node:crypto';
import { PredyxApiError, PredyxNetworkError } from './errors.ts';
import { expressHandler, type ExpressHandlerOptions, type Middleware, type NodeLikeRequest } from './handler.ts';
import { signRequest, toPrivateKey } from './signing.ts';
import type {
  Balance,
  CreateMarketRequest,
  BatchCreateUsersResult,
  CreateUserRequest,
  EventsPage,
  FeeDefaults,
  Json,
  ListUsersQuery,
  Market,
  MoveRequest,
  OrderRequest,
  PartnerEvent,
  PartnerFees,
  PlatformFees,
  StatementQuery,
  SubUser,
  TradeRequest,
  UpdateMarketRequest,
  WebhookConfig,
} from './types.ts';

export interface PredyxClientOptions {
  /** API key id, `pk_` + 24 hex. */
  keyId: string;
  /** The key's Ed25519 private key (KeyObject or PKCS#8 PEM). Never leaves the partner's server. */
  privateKey: KeyObject | string;
  /** Default https://bridge.predyx.com. */
  baseUrl?: string;
  /** Per-attempt timeout, default 10 s. */
  timeoutMs?: number;
  /**
   * Retries for answers that are safe to repeat (network error, 429, 502–504). Writes are retried
   * only with an Idempotency-Key, which the client then keeps across attempts. Default 2.
   */
  retries?: number;
  fetch?: typeof fetch;
  /**
   * Called once per request() when it ends (success, API error or network error), with the
   * client-side time and the bridge / service timing headers if the answer carried them.
   * Errors thrown here are ignored; nothing else about the request changes.
   */
  onTiming?: (info: RequestTiming) => void;
  /**
   * Called with every successful answer before it is returned. An error thrown here fails the
   * call (used by `responseChecker('throw')` from `@predyxcom/partner-sdk/contract`).
   */
  onResponse?: (info: ResponseInfo) => void;
  /** For tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** What onResponse receives: one successful answer, its body parsed. */
export interface ResponseInfo {
  method: string;
  /** Path and query as sent. */
  path: string;
  status: number;
  body: unknown;
}

/** What onTiming receives. All times in milliseconds. */
export interface RequestTiming {
  method: string;
  /** Path without the query string. */
  path: string;
  /** HTTP status of the last attempt; null when no answer came (network error, timeout). */
  status: number | null;
  ok: boolean;
  /** Whole call, including retries and their back-off. */
  totalMs: number;
  /** The last attempt only (fetch until the body was read). */
  lastAttemptMs: number;
  /** 1 + number of retries. */
  attempts: number;
  requestId: string | null;
  /** Service steps from `Server-Timing` (e.g. guard, sub_user, payment_http, total). */
  serverTiming?: Record<string, number>;
  /** bridge-auth phases from `X-Bridge-Timing` (parse, key, sig, nonce, rate, sign, total). */
  bridgeTiming?: Record<string, number>;
}

/** `name;dur=1.2;desc="x2", other;dur=3` -> { name: 1.2, other: 3 }; entries without dur are skipped. */
export function parseServerTiming(value: string | null | undefined): Record<string, number> | undefined {
  if (!value) return undefined;
  const out: Record<string, number> = {};
  for (const entry of value.split(',')) {
    const [name, ...params] = entry.trim().split(';');
    const dur = params.map((p) => p.trim()).find((p) => p.startsWith('dur='));
    const ms = dur ? Number(dur.slice(4)) : NaN;
    if (name && Number.isFinite(ms)) out[name.trim()] = (out[name.trim()] ?? 0) + ms;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `parse=0.05;key=0.02(hit);total=1.4` -> { parse: 0.05, key: 0.02, total: 1.4 }. */
export function parseBridgeTiming(value: string | null | undefined): Record<string, number> | undefined {
  if (!value) return undefined;
  const out: Record<string, number> = {};
  for (const part of value.split(';')) {
    const m = /^([A-Za-z][\w-]*)=(\d+(?:\.\d+)?)(?:\([\w-]*\))?$/.exec(part.trim());
    if (m) out[m[1]!] = Number(m[2]);
  }
  return Object.keys(out).length ? out : undefined;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /**
   * Required by the bridge on money and create routes; the client makes one if not given.
   * 8–128 characters of `A-Z a-z 0-9 . _ : -`; anything else answers `401 bad_headers`.
   */
  idempotencyKey?: string;
  /** Set for the routes whose Idempotency-Key the bridge requires. */
  idempotent?: boolean;
}

const enc = encodeURIComponent;

/** `GET /v1/markets` filters and sorts. */
export interface MarketListQuery {
  /** `open` = not resolved; `closed` = ended, not resolved yet. */
  status?: 'all' | 'open' | 'closed' | 'resolved';
  /** `trending` = most recently updated; `ending` = open markets ending soonest. Default `newest`. */
  sort?: 'newest' | 'trending' | 'volume' | 'traders' | 'ending';
  category?: string;
  type?: 'binary' | 'multiple';
  pricing?: 'lmsr' | 'clob' | 'hybrid';
  /** Text in the title. */
  q?: string;
  limit?: number;
  cursor?: string;
}

/** Beyond this the partner server's clock is misconfigured: the client reports it instead of correcting. */
export const MAX_CLOCK_CORRECTION_MS = 3_600_000;

/** Our clock from a stale_timestamp answer (X-Predyx-Server-Time header or serverTime in the body), in ms. */
function serverTimeOf(res: Response, body: unknown): number | null {
  const fromBody = body && typeof body === 'object' ? (body as { serverTime?: unknown }).serverTime : undefined;
  const raw = res.headers.get('x-predyx-server-time') ?? (fromBody === undefined ? null : String(fromBody));
  if (raw === null || !/^\d{9,11}$/.test(raw.trim())) return null;
  return Number(raw.trim()) * 1000;
}

/**
 * Server-side client for bridge.predyx.com/v1. Signs every request (fresh nonce and timestamp
 * per attempt), adds an Idempotency-Key where the bridge needs one, retries what is safe, and
 * turns error answers into PredyxApiError.
 */
export class PredyxClient {
  private readonly keyId: string;
  private readonly privateKey: KeyObject;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onTiming?: (info: RequestTiming) => void;
  private readonly onResponse?: (info: ResponseInfo) => void;
  /** Bridge clock minus this server's clock, learned from a stale_timestamp answer. */
  private offsetMs = 0;

  constructor(o: PredyxClientOptions) {
    if (!/^pk_[0-9a-f]{24}$/.test(o.keyId)) throw new Error('keyId must look like pk_ followed by 24 hex characters');
    this.keyId = o.keyId;
    this.privateKey = toPrivateKey(o.privateKey);
    this.baseUrl = (o.baseUrl ?? 'https://bridge.predyx.com').replace(/\/$/, '');
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.retries = Math.max(0, o.retries ?? 2);
    this.fetchImpl = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onTiming = o.onTiming;
    this.onResponse = o.onResponse;
  }

  private reportTiming(info: Omit<RequestTiming, 'serverTiming' | 'bridgeTiming'>, res?: Response): void {
    if (!this.onTiming) return;
    try {
      const timing: RequestTiming = { ...info };
      const server = parseServerTiming(res?.headers.get('server-timing'));
      const bridge = parseBridgeTiming(res?.headers.get('x-bridge-timing'));
      if (server) timing.serverTiming = server;
      if (bridge) timing.bridgeTiming = bridge;
      this.onTiming(timing);
    } catch {
      // a failing callback never changes the request
    }
  }

  /**
   * How far this server's clock is from the bridge's (ms, bridge minus local), as learned from the
   * last stale_timestamp answer; 0 until then. Keep the server on NTP: this only papers over drift.
   */
  get clockOffsetMs(): number {
    return this.offsetMs;
  }

  /** Low-level call; the typed methods below use it. */
  async request<T = Json>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const pathAndQuery = path + queryString(opts.query);
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const idempotencyKey = opts.idempotencyKey ?? (opts.idempotent ? randomUUID() : undefined);
    const canRetry = method === 'GET' || !!idempotencyKey;
    let attempt = 0;
    let clockRetried = false;
    const started = performance.now();
    const timing = (status: number | null, attemptStart: number, res?: Response) =>
      this.reportTiming(
        {
          method,
          path,
          status,
          ok: !!res?.ok,
          totalMs: performance.now() - started,
          lastAttemptMs: performance.now() - attemptStart,
          attempts: attempt + 1,
          requestId: res?.headers.get('x-request-id') ?? null,
        },
        res,
      );
    for (;;) {
      const attemptStart = performance.now();
      const headers = signRequest({
        keyId: this.keyId,
        privateKey: this.privateKey,
        method,
        pathAndQuery,
        body,
        idempotencyKey,
        nowSeconds: Math.floor((this.now() + this.offsetMs) / 1000),
      });
      let res: Response;
      try {
        res = await this.fetchImpl(this.baseUrl + pathAndQuery, {
          method,
          headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (canRetry && attempt < this.retries) {
          await this.sleep(backoff(attempt++));
          continue;
        }
        timing(null, attemptStart);
        throw new PredyxNetworkError(`${method} ${path} got no answer`, err);
      }
      const text = await res.text();
      const parsed = text ? safeJson(text) : null;
      if (res.ok) {
        timing(res.status, attemptStart, res);
        this.onResponse?.({ method, path: pathAndQuery, status: res.status, body: parsed });
        return parsed as T;
      }
      const error = new PredyxApiError(res.status, parsed, res.headers.get('x-request-id'));
      // The bridge refused the timestamp before doing anything, so sending again is safe for any
      // route: once, newly signed (fresh nonce, same Idempotency-Key), with the learned offset.
      if (res.status === 401 && error.code === 'stale_timestamp' && !clockRetried) {
        const serverMs = serverTimeOf(res, parsed);
        if (serverMs !== null) {
          const offset = serverMs - this.now();
          if (Math.abs(offset) > MAX_CLOCK_CORRECTION_MS) {
            timing(res.status, attemptStart, res);
            throw new PredyxApiError(
              res.status,
              {
                ...(parsed && typeof parsed === 'object' ? parsed : {}),
                error: 'stale_timestamp',
                message: `this server's clock is ${Math.round(Math.abs(offset) / 1000)} s ${offset < 0 ? 'ahead of' : 'behind'} the bridge's; more than an hour is not corrected: fix the server clock (NTP)`,
              },
              res.headers.get('x-request-id'),
            );
          }
          this.offsetMs = offset;
          clockRetried = true;
          continue;
        }
      }
      if (canRetry && error.isRetryable && attempt < this.retries) {
        await this.sleep(backoff(attempt++, res.headers.get('retry-after')));
        continue;
      }
      timing(res.status, attemptStart, res);
      throw error;
    }
  }

  // ----------------------------------------------------------- balance and users

  balance = () => this.request<Balance>('GET', '/v1/balance');

  users = {
    create: (body: CreateUserRequest, o: { idempotencyKey?: string } = {}) => this.request<SubUser & { created: boolean }>('POST', '/v1/users', { body, idempotent: true, ...o }),
    /**
     * Up to 100 users in one call; existing ones come back with created=false, so the same batch
     * can be retried. Each row says ok or carries that user's error.
     */
    createMany: (users: CreateUserRequest[], o: { idempotencyKey?: string } = {}) =>
      this.request<BatchCreateUsersResult>('POST', '/v1/users/batch', { body: { users }, idempotent: true, ...o }),
    list: (q: ListUsersQuery = {}) => this.request<{ users: Json[]; nextCursor: string | null }>('GET', '/v1/users', { query: { q: q.q, sort: q.sort, limit: q.limit, cursor: q.cursor } }),
    get: (externalUserId: string) => this.request<Json>('GET', `/v1/users/${enc(externalUserId)}`),
    allocate: (externalUserId: string, body: MoveRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Json>('POST', `/v1/users/${enc(externalUserId)}/allocate`, { body: { ...body, amountSats: String(body.amountSats) }, idempotent: true, ...o }),
    takeBack: (externalUserId: string, body: MoveRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Json>('POST', `/v1/users/${enc(externalUserId)}/take-back`, { body: { ...body, amountSats: String(body.amountSats) }, idempotent: true, ...o }),
    transactions: (externalUserId: string, q: { limit?: number; cursor?: string } = {}) => this.request<Json>('GET', `/v1/users/${enc(externalUserId)}/transactions`, { query: q }),
    positions: (externalUserId: string, q: { status?: 'open' | 'closed' | 'resoluted' | 'exited' | 'all'; page?: number; limit?: number } = {}) =>
      this.request<Json>('GET', `/v1/users/${enc(externalUserId)}/positions`, { query: q }),
    /** With marketId: all orders in that market. Without: open orders in every market, paged (page 1-20, limit 1-50). */
    orders: (externalUserId: string, marketId?: string, page: { page?: number; limit?: number } = {}) =>
      this.request<Json>('GET', '/v1/users/' + enc(externalUserId) + '/orders', {
        query: marketId ? { marketId } : { page: page.page === undefined ? undefined : String(page.page), limit: page.limit === undefined ? undefined : String(page.limit) },
      }),
  };

  statements = (q: StatementQuery = {}) =>
    this.request<Json>('GET', '/v1/statements', { query: { from: q.from, to: q.to, limit: q.limit, cursor: q.cursor, types: q.types?.join(',') } });

  // ----------------------------------------------------------- treasury

  deposits = {
    create: (body: { amountSats: string | number }, o: { idempotencyKey?: string } = {}) =>
      this.request<Json>('POST', '/v1/deposits', { body: { amountSats: String(body.amountSats) }, idempotent: true, ...o }),
    get: (depositId: string) => this.request<Json>('GET', `/v1/deposits/${enc(depositId)}`),
  };

  /** Read-only: withdrawals are requested in the partner panel, by a person with a second factor. */
  withdrawals = {
    list: (q: { limit?: number } = {}) => this.request<Json>('GET', '/v1/withdrawals', { query: q }),
    get: (withdrawalId: string) => this.request<Json>('GET', `/v1/withdrawals/${enc(withdrawalId)}`),
  };

  /** The last closed-loop check of the partner's money; null until the first check has run. */
  reconciliation = async (): Promise<Json | null> => {
    try {
      return await this.request<Json>('GET', '/v1/reconciliation');
    } catch (err) {
      if (err instanceof PredyxApiError && err.status === 404) return null;
      throw err;
    }
  };

  /**
   * What the partner earned over a range: fees from its markets, Predyx's share, settled market
   * results, money in and out, and a daily series. Amounts are whole sats as strings.
   */
  pnl = (q: { range?: 'daily' | 'weekly' | 'monthly' | 'yearly' | 'all'; from?: string; to?: string } = {}) =>
    this.request<Json>('GET', '/v1/pnl', { query: { range: q.range, from: q.from, to: q.to } });

  // ----------------------------------------------------------- markets

  /**
   * Prices and 1h / 1d changes of up to 50 markets in one call (for lists: one call per page, not
   * one per market). Ids that are not yours are left out.
   */
  /** The categories the partner's markets use, most open markets first. */
  categories = () => this.request<{ categories: Array<{ slug: string; marketCount: number; openMarketCount: number }> }>('GET', '/v1/categories');

  prices = {
    many: (marketIds: string[]) =>
      this.request<{ prices: Json[] }>('GET', '/v1/prices', { query: { marketIds: [...new Set(marketIds)].slice(0, 50).join(',') } }),
  };

  markets = {
    create: (body: CreateMarketRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Market & { funded: boolean }>('POST', '/v1/markets', { body: normaliseLiquidity(body), idempotent: true, ...o }),
    /** Filtered and sorted on the server (Predyx's sorts). Prices: `prices.many` for the page. */
    list: (q: MarketListQuery = {}) =>
      this.request<{ markets: Market[]; nextCursor: string | null }>('GET', '/v1/markets', { query: { status: q.status, sort: q.sort, category: q.category, type: q.type, pricing: q.pricing, q: q.q, limit: q.limit, cursor: q.cursor } }),
    get: (marketId: string) => this.request<Market>('GET', `/v1/markets/${enc(marketId)}`),
    update: (marketId: string, body: UpdateMarketRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Market>('PATCH', `/v1/markets/${enc(marketId)}`, { body, idempotent: true, ...o }),
    pause: (marketId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/pause`, { idempotent: true }),
    resume: (marketId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/resume`, { idempotent: true }),
    trades: (marketId: string, q: { limit?: number; cursor?: string } = {}) => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/trades`, { query: q }),
    pnl: (marketId: string, range: 'daily' | 'weekly' | 'monthly' | 'yearly' = 'weekly') => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/pnl`, { query: { range } }),
    prices: (marketId: string) => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/prices`),
    chart: (marketId: string, period: '15m' | '1d' | '1w' | '1m' | '1y' | 'all' = '1d') => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/chart`, { query: { period } }),
    /** What a market buy of `amountSats` would get now (shares, average price, impact, fees). */
    /**
     * What a market trade would get now. Buy: amountSats = the whole stake. Sell: amountSats =
     * what to receive after fees (answers the shares it takes), or shares (what they pay).
     */
    quote: (marketId: string, q: { outcomeId: string; side?: 'buy' | 'sell'; amountSats?: string | number; shares?: number }) =>
      this.request<Json>('GET', `/v1/markets/${enc(marketId)}/quote`, {
        query: {
          outcomeId: q.outcomeId,
          side: q.side,
          amountSats: q.amountSats === undefined ? undefined : String(q.amountSats),
          shares: q.shares === undefined ? undefined : String(q.shares),
        },
      }),
    orderbook: (marketId: string, outcomeId: string) => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/orderbook`, { query: { outcomeId } }),
    // Resolution (scope `resolve`)
    resolve: (marketId: string, winningOutcomeId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/resolve`, { body: { winningOutcomeId }, idempotent: true }),
    eliminate: (marketId: string, outcomeId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/eliminate`, { body: { outcomeId }, idempotent: true }),
    freeze: (marketId: string, outcomeId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/freeze`, { body: { outcomeId }, idempotent: true }),
    unfreeze: (marketId: string, outcomeId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/unfreeze`, { body: { outcomeId }, idempotent: true }),
    void: (marketId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/void`, { body: {}, idempotent: true }),
    collect: (marketId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/collect`, { body: {}, idempotent: true }),
    settlementPreview: (marketId: string) => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/settlement-preview`),
  };

  fees = {
    get: () => this.request<FeeDefaults>('GET', '/v1/fees'),
    /** Set or clear (null) the partner's defaults for new markets. */
    set: (body: { [K in keyof PartnerFees]?: number | null }) => this.request<FeeDefaults>('PUT', '/v1/fees', { body }),
    platform: () => this.request<PlatformFees>('GET', '/v1/fees/platform'),
  };

  // ----------------------------------------------------------- trading

  trades = {
    create: (body: TradeRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Json>('POST', '/v1/trades', { body: 'amountSats' in body ? { ...body, amountSats: String(body.amountSats) } : body, idempotent: true, ...o }),
  };

  orders = {
    create: (body: OrderRequest, o: { idempotencyKey?: string } = {}) => this.request<Json>('POST', '/v1/orders', { body, idempotent: true, ...o }),
    cancel: (orderId: string, externalUserId: string) =>
      this.request<Json>('DELETE', `/v1/orders/${enc(orderId)}`, { query: { externalUserId }, idempotent: true }),
  };

  // ----------------------------------------------------------- events and webhook

  events = {
    list: (q: { after?: string; limit?: number; types?: string[] } = {}) =>
      this.request<EventsPage>('GET', '/v1/events', { query: { after: q.after, limit: q.limit, types: q.types?.join(',') } }),
    /**
     * Every event after `after`, page by page, in order. Store `event.cursor` once an event is
     * handled; restart from it after a crash.
     */
    iterate: async function* (this: PredyxClient, q: { after?: string; limit?: number; types?: string[] } = {}): AsyncGenerator<PartnerEvent> {
      let after = q.after ?? '0';
      for (;;) {
        const page = await this.events.list({ ...q, after });
        for (const e of page.events) yield e;
        if (!page.hasMore || page.events.length === 0) return;
        after = page.nextCursor;
      }
    }.bind(this),
  };

  webhook = {
    get: () => this.request<WebhookConfig>('GET', '/v1/webhook'),
    set: (body: { url?: string; enabled?: boolean }) => this.request<WebhookConfig>('PUT', '/v1/webhook', { body }),
    deliveries: (q: { limit?: number } = {}) => this.request<Json>('GET', '/v1/webhook/deliveries', { query: q }),
  };

  /**
   * UI kit backend as Express / Connect middleware, bound to this client:
   *
   *   app.use('/predyx', predyx.handler({ getUserId: (req) => req.session.userId }));
   *
   * Same as expressHandler({ client: this, ... }); see createHandler for the route list.
   */
  handler<Req extends NodeLikeRequest = any>(o: Omit<ExpressHandlerOptions<Req>, 'client'>): Middleware<Req> {
    return expressHandler<Req>({ ...o, client: this });
  }
}

function queryString(q?: RequestOptions['query']): string {
  if (!q) return '';
  const parts = Object.entries(q)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${enc(k)}=${enc(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

function normaliseLiquidity(body: CreateMarketRequest): CreateMarketRequest {
  return body.liquiditySats === undefined ? body : { ...body, liquiditySats: String(body.liquiditySats) };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 500) };
  }
}

/** 0.5 s, 1 s, 2 s ... capped at 8 s; honours Retry-After (seconds) when the server sends one. */
function backoff(attempt: number, retryAfter?: string | null): number {
  const ra = Number(retryAfter);
  if (Number.isFinite(ra) && ra > 0) return Math.min(30_000, ra * 1000);
  return Math.min(8_000, 500 * 2 ** attempt);
}
