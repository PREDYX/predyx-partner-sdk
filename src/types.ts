/**
 * Partner contract types (bridge API v1). Amounts in sats are strings; times are ISO 8601.
 * Source of truth: openapi/partner-api.v1.yaml and https://partners.predyx.com/docs.
 * Responses not typed in detail here are returned as plain objects (`Json`).
 */
export type Sats = string;
export type Json = Record<string, unknown>;

export type Scope = 'balances' | 'markets' | 'trade' | 'resolve';

export interface Balance {
  availableSats: Sats;
  lockedSats: Sats;
  allocatedAvailableSats: Sats;
  allocatedLockedSats: Sats;
  marketsSats: Sats;
  totalSats: Sats;
  subUserCount: number;
  [k: string]: unknown;
}

export interface SubUser {
  externalUserId: string;
  displayName: string | null;
  status: 'ACTIVE' | 'FROZEN';
  createdAt: string;
  [k: string]: unknown;
}

export interface CreateUserRequest {
  externalUserId: string;
  displayName?: string;
}

export type BatchCreateUserRow =
  | { externalUserId: string; ok: true; created: boolean; displayName: string | null; status: 'ACTIVE' | 'FROZEN'; createdAt: string }
  | { externalUserId: string; ok: false; error: { status: number; code: string | null; message: string } };

export interface BatchCreateUsersResult {
  users: BatchCreateUserRow[];
  created: number;
  failed: number;
}

export interface ListUsersQuery {
  q?: string;
  sort?: 'balance_desc' | 'balance_asc' | 'created_desc' | 'created_asc' | 'external_id_asc';
  limit?: number;
  cursor?: string;
}

export interface MoveRequest {
  amountSats: Sats | number;
  /** Informational: the amount in the partner's own unit, written to the statement. */
  display?: { unit: string; amount: string; satsPerUnit: string };
}

export interface StatementQuery {
  types?: string[];
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export type MarketType = 'binary' | 'multiple';
export type Pricing = 'lmsr' | 'clob' | 'hybrid';
/**
 * `voided`: every stake refunded, no winner. The bridge is adding this status; until it does, a
 * voided market comes as `resolved` with `winningOutcomeId: null`.
 */
export type MarketStatus = 'pending' | 'open' | 'paused' | 'closed' | 'resolved' | 'voided';

/** The partner's own fees on a market, in basis points (0.35% = 35). */
export interface PartnerFees {
  buyBps: number;
  sellBps: number;
  winBps: number;
  limitBuyBps: number;
  limitSellBps: number;
}

/**
 * A new market. Rules the server enforces:
 * - `type: 'binary'` has exactly 2 outcomes, `'multiple'` 2..50;
 * - LMSR (`pricing: 'lmsr'`, default) needs `liquiditySats` from your treasury
 *   (`400 liquiditySats is too small for this market` when it cannot back the curve);
 *   order-book (`'clob'`) takes no liquidity (`400` if sent);
 * - a `'multiple'` + `'clob'` market must include an outcome titled exactly
 *   `Other / None of the above` (the catch-all), or the answer is 400;
 * - `markets.collect()` after resolution applies to LMSR markets only.
 */
export interface CreateMarketRequest {
  title: string;
  description?: string;
  imageUrl?: string;
  categories?: string[];
  type?: MarketType;
  pricing?: Pricing;
  outcomes: Array<{ title: string; imageUrl?: string }>;
  endTime: string;
  liquiditySats?: Sats | number;
  initialProbabilities?: number[];
  fees?: Partial<PartnerFees>;
  /** Fixed fee in sats on every trade and winning payout line (0..1000, default 1). Creation only. */
  fixedTradeFeeSats?: number;
}

export interface UpdateMarketRequest {
  title?: string;
  description?: string;
  imageUrl?: string;
  categories?: string[];
  endTime?: string;
  fees?: Partial<PartnerFees>;
}

export interface PartnerOutcome {
  outcomeId: string;
  noOutcomeId?: string;
  title: string;
  imageUrl: string | null;
  frozen: boolean;
}

export interface Market {
  marketId: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  categories: string[];
  type: MarketType;
  pricing: Pricing;
  status: MarketStatus;
  endTime: string | null;
  createdAt: string;
  outcomes: PartnerOutcome[];
  winningOutcomeId: string | null;
  /** When the market was resolved or voided. Not sent by the bridge yet (optional until it is). */
  resolvedAt?: string | null;
  volumeSats: Sats;
  traderCount: number;
  fees: PartnerFees;
  /** Fixed fee in sats on every trade and winning payout line (set at creation). */
  fixedTradeFeeSats?: number;
}

export interface FeeDefaults {
  fees: PartnerFees;
  overrides: Partial<PartnerFees>;
  predyxDefaults: PartnerFees;
}

export interface PlatformFees {
  feeShareBps: number;
  tradeFeeBps: number;
  tradeFeeFixedSats: Sats;
  depositFeeBps: number;
}

/**
 * A market trade. Rules the server enforces:
 * - a buy spends at least 100 sats (`400 Minimum stake is 100 sats.`);
 * - `maxSlippageBps` is 0..500, default 200 (2 %): how far the average fill may move from the current price;
 * - on an order-book (clob) market a market buy only fills against resting orders.
 */
export type TradeRequest =
  | { externalUserId: string; marketId: string; outcomeId: string; side: 'buy'; amountSats: Sats | number; maxSlippageBps?: number }
  /** Sell by amount: at least this much after fees, sized into whole shares (as the sell quote). */
  | { externalUserId: string; marketId: string; outcomeId: string; side: 'sell'; amountSats: Sats | number; shares?: never; maxSlippageBps?: number }
  /** Sell a number of shares (e.g. a whole position). */
  | { externalUserId: string; marketId: string; outcomeId: string; side: 'sell'; shares: number; amountSats?: never; maxSlippageBps?: number };

/**
 * A limit or stop order: order-book (clob) markets only (`400` on LMSR).
 * - a buy is at least 100 shares (`400 Order size must be at least 100 shares`), also when sized
 *   with `amountSats`; a sell is at least 1 share;
 * - `price` is a probability on a 0.01 tick (`400 Price must be in increments of 0.01`);
 * - at most 50 open limit and 50 pending stop orders per user;
 * - `postOnly` that would cross the book answers `400 POST_ONLY_WOULD_CROSS`;
 * - `timeInForce: 'gtd'` needs a future `expiresAt`.
 */
export interface OrderRequest {
  externalUserId: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'limit' | 'stop';
  /** Size in shares, or amountSats (exactly one): sized into whole shares at the order's price. */
  shares?: number;
  amountSats?: Sats | number;
  price?: number;
  stopPrice?: number;
  stopType?: 'limit' | 'market';
  timeInForce?: 'gtc' | 'ioc' | 'fok' | 'gtd';
  expiresAt?: string;
  postOnly?: boolean;
}

export type PartnerEventType =
  | 'balance.allocated'
  | 'balance.deallocated'
  | 'trade.filled'
  | 'trade.refunded'
  | 'trade.rejected'
  | 'payout.credited'
  | 'partner.deposit.completed'
  | 'partner.withdraw.completed'
  | 'partner.withdraw.failed'
  | 'market.resolved'
  | 'market.voided'
  | 'market.candidate_eliminated'
  | 'limit.exceeded'
  | 'partner.status.changed'
  | 'partner.key.added'
  | 'partner.key.revoked'
  | 'partner.key.expiring'
  | 'partner.publishable_key.added'
  | 'partner.publishable_key.revoked'
  | 'user.frozen'
  | 'user.unfrozen'
  | 'partner.limit.changed'
  | 'partner.platform_fee.changed'
  | 'webhook.disabled';

export interface PartnerEvent {
  eventId: string;
  /** Pass as `after` to read on from this event. */
  cursor: string;
  type: PartnerEventType | string;
  occurredAt: string;
  data: Json;
}

export interface EventsPage {
  events: PartnerEvent[];
  nextCursor: string;
  hasMore: boolean;
}

export interface WebhookConfig {
  url: string | null;
  enabled: boolean;
  disabledReason: string | null;
  failingSince: string | null;
  lastError: string | null;
  signingPublicKey: string | null;
}
