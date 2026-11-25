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
  /** For tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Required by the bridge on money and create routes; the client makes one if not given. */
  idempotencyKey?: string;
  /** Set for the routes whose Idempotency-Key the bridge requires. */
  idempotent?: boolean;
}

const enc = encodeURIComponent;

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
  }

  /** Low-level call; the typed methods below use it. */
  async request<T = Json>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const pathAndQuery = path + queryString(opts.query);
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const idempotencyKey = opts.idempotencyKey ?? (opts.idempotent ? randomUUID() : undefined);
    const canRetry = method === 'GET' || !!idempotencyKey;
    let attempt = 0;
    for (;;) {
      const headers = signRequest({
        keyId: this.keyId,
        privateKey: this.privateKey,
        method,
        pathAndQuery,
        body,
        idempotencyKey,
        nowSeconds: Math.floor(this.now() / 1000),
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
        throw new PredyxNetworkError(`${method} ${path} got no answer`, err);
      }
      const text = await res.text();
      const parsed = text ? safeJson(text) : null;
      if (res.ok) return parsed as T;
      const error = new PredyxApiError(res.status, parsed, res.headers.get('x-request-id'));
      if (canRetry && error.isRetryable && attempt < this.retries) {
        await this.sleep(backoff(attempt++, res.headers.get('retry-after')));
        continue;
      }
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
    orders: (externalUserId: string, marketId: string) => this.request<Json>('GET', `/v1/users/${enc(externalUserId)}/orders`, { query: { marketId } }),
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

  reconciliation = () => this.request<Json>('GET', '/v1/reconciliation');

  /**
   * What the partner earned over a range: fees from its markets, Predyx's share, settled market
   * results, money in and out, and a daily series. Amounts are whole sats as strings.
   */
  pnl = (q: { range?: 'daily' | 'weekly' | 'monthly' | 'yearly' | 'all'; from?: string; to?: string } = {}) =>
    this.request<Json>('GET', '/v1/pnl', { query: { range: q.range, from: q.from, to: q.to } });

  // ----------------------------------------------------------- markets

  markets = {
    create: (body: CreateMarketRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Market & { funded: boolean }>('POST', '/v1/markets', { body: normaliseLiquidity(body), idempotent: true, ...o }),
    list: (q: { status?: 'all' | 'open' | 'resolved'; limit?: number; cursor?: string } = {}) =>
      this.request<{ markets: Market[]; nextCursor: string | null }>('GET', '/v1/markets', { query: q }),
    get: (marketId: string) => this.request<Market>('GET', `/v1/markets/${enc(marketId)}`),
    update: (marketId: string, body: UpdateMarketRequest, o: { idempotencyKey?: string } = {}) =>
      this.request<Market>('PATCH', `/v1/markets/${enc(marketId)}`, { body, idempotent: true, ...o }),
    pause: (marketId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/pause`, { idempotent: true }),
    resume: (marketId: string) => this.request<Json>('POST', `/v1/markets/${enc(marketId)}/resume`, { idempotent: true }),
    trades: (marketId: string, q: { limit?: number; cursor?: string } = {}) => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/trades`, { query: q }),
    pnl: (marketId: string, range: 'daily' | 'weekly' | 'monthly' | 'yearly' = 'weekly') => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/pnl`, { query: { range } }),
    prices: (marketId: string) => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/prices`),
    chart: (marketId: string, period: '15m' | '1d' | '1w' | '1m' | '1y' | 'all' = '1d') => this.request<Json>('GET', `/v1/markets/${enc(marketId)}/chart`, { query: { period } }),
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
