import { randomBytes, randomUUID } from 'node:crypto';

/**
 * Test mode: an in-memory stand-in for the bridge, for the partner's own tests and
 * local development. Pass `bridge.fetch` to `new PredyxClient({ fetch })`; signatures are not
 * checked. Answers have the documented shapes (checked against the API document in this repo's
 * tests), with the real units: one share pays 1 sat if its outcome wins, so buying `n` sats at
 * price `p` gives `floor(n / p)` shares and selling `s` shares pays `floor(s × p)` sats.
 *
 * Simulated: treasury balance, sub-users, allocate / take back (with the default per-request
 * limit and Idempotency-Key replay), markets (three sample markets unless `sampleMarkets: false`),
 * fixed prices, market buys and sells, positions with value and P/L, recent trades, the event
 * feed and the webhook settings. Answered but empty: chart (a flat line), order book, orders.
 * Not simulated: fees, limit and stop orders, price movement.
 */
export interface TestBridgeOptions {
  treasurySats?: bigint;
  /** Price of the first outcome of a binary market (the other one is 1 - price). Default 0.5. */
  price?: number;
  maxAllocateSats?: bigint;
  /** Start with three sample markets. Default true. */
  sampleMarkets?: boolean;
}

interface Holding {
  shares: number;
  costSats: number;
  boughtSats: number;
  soldSats: number;
  lastTradeAt: string;
}

interface User {
  externalUserId: string;
  displayName: string | null;
  status: 'ACTIVE' | 'FROZEN';
  availableSats: bigint;
  createdAt: string;
  holdings: Map<string, Holding>;
  /** Statement entries touching this user, newest first. */
  entries: Array<Record<string, unknown>>;
}

interface Outcome {
  outcomeId: string;
  noOutcomeId?: string;
  title: string;
  imageUrl: string | null;
  frozen: boolean;
  price: number;
}

interface Market {
  marketId: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  categories: string[];
  type: 'binary' | 'multiple';
  pricing: string;
  status: 'open' | 'paused' | 'resolved' | 'voided';
  resolvedAt: string | null;
  endTime: string | null;
  createdAt: string;
  outcomes: Outcome[];
  winningOutcomeId: string | null;
  volumeSats: bigint;
  traders: Set<string>;
  fees: Record<string, number>;
  trades: Array<Record<string, unknown>>;
}

const PARTNER_ID = 'p_7e57000000000000';

export function createTestBridge(o: TestBridgeOptions = {}) {
  let treasury = o.treasurySats ?? 10_000_000n;
  const firstPrice = o.price ?? 0.5;
  const maxAllocate = o.maxAllocateSats ?? 500_000n;
  const users = new Map<string, User>();
  const markets = new Map<string, Market>();
  const events: Array<{ eventId: string; cursor: string; type: string; occurredAt: string; data: Record<string, unknown> }> = [];
  const replays = new Map<string, { status: number; body: unknown; fingerprint: string }>();
  let webhook: { url: string | null; enabled: boolean } = { url: null, enabled: false };

  const now = () => new Date().toISOString();
  const emit = (type: string, data: Record<string, unknown>) =>
    events.push({ eventId: `evt_${randomBytes(12).toString('hex')}`, cursor: String(events.length + 1), type, occurredAt: now(), data });
  const err = (status: number, code: string, message: string) => ({ status, body: { statusCode: status, code, message } });
  // As the real bridge answers pause, resume, resolve and void on a resolved market (no code).
  const final = (m: { status: string }) => m.status === 'resolved' || m.status === 'voided';
  const alreadyResolved = () => ({ status: 400, body: { statusCode: 400, message: 'Market is already resolved', error: 'Bad Request' } });
  const amount = (v: unknown) => (/^[1-9]\d{0,15}$/.test(String(v)) ? BigInt(String(v)) : null);
  const userView = (u: User) => ({ externalUserId: u.externalUserId, displayName: u.displayName, status: u.status, availableSats: u.availableSats.toString(), lockedSats: '0', createdAt: u.createdAt });
  const marketView = (m: Market) => ({
    marketId: m.marketId,
    title: m.title,
    description: m.description,
    imageUrl: m.imageUrl,
    categories: m.categories,
    type: m.type,
    pricing: m.pricing,
    status: m.status,
    endTime: m.endTime,
    createdAt: m.createdAt,
    outcomes: m.outcomes.map(({ price: _p, ...x }) => x),
    winningOutcomeId: m.winningOutcomeId,
    resolvedAt: m.resolvedAt,
    volumeSats: m.volumeSats.toString(),
    traderCount: m.traders.size,
    fees: m.fees,
  });

  const addMarket = (body: Record<string, any>): Market => {
    const type = body.type === 'multiple' ? 'multiple' : 'binary';
    const titles: string[] = (body.outcomes ?? []).map((x: { title: string }) => x.title);
    const n = titles.length || 2;
    const prices = type === 'binary' ? [firstPrice, Math.round((1 - firstPrice) * 100) / 100] : titles.map(() => Math.round((1 / n) * 100) / 100);
    const m: Market = {
      marketId: randomUUID(),
      title: String(body.title ?? 'Untitled'),
      description: body.description ?? null,
      imageUrl: body.imageUrl ?? null,
      categories: body.categories ?? ['question'],
      type,
      pricing: body.pricing ?? 'lmsr',
      status: 'open',
      endTime: body.endTime ?? null,
      createdAt: now(),
      outcomes: (body.outcomes ?? []).map((x: { title: string; imageUrl?: string }, i: number) => ({
        outcomeId: randomUUID(),
        ...(type === 'multiple' ? { noOutcomeId: randomUUID() } : {}),
        title: x.title,
        imageUrl: x.imageUrl ?? null,
        frozen: false,
        price: prices[i] ?? 0.5,
      })),
      winningOutcomeId: null,
      resolvedAt: null,
      volumeSats: 0n,
      traders: new Set(),
      fees: { buyBps: 35, sellBps: 45, winBps: 20, limitBuyBps: 0, limitSellBps: 0, ...(body.fees ?? {}) },
      trades: [],
    };
    markets.set(m.marketId, m);
    return m;
  };

  if (o.sampleMarkets !== false) {
    const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
    addMarket({ title: 'Will it rain in Istanbul tomorrow?', description: 'Sample market (test mode).', categories: ['weather'], outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: inDays(1) });
    addMarket({ title: 'Will Bitcoin close above $150k this year?', description: 'Sample market (test mode).', categories: ['crypto'], outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: inDays(30) });
    addMarket({ title: 'Who wins the cup final?', description: 'Sample market (test mode).', type: 'multiple', categories: ['sports'], outcomes: [{ title: 'Team A' }, { title: 'Team B' }, { title: 'Team C' }, { title: 'Team D' }], endTime: inDays(7) });
  }

  // Fixed prices in test mode: no change over the hour or the day.
  const pricesOf = (m: Market) => ({
    marketId: m.marketId,
    outcomes: m.outcomes.map((x) => ({ outcomeId: x.outcomeId, price: x.price, change1h: 0, change1d: 0, high1d: x.price, low1d: x.price })),
    updatedAt: m.createdAt,
  });

  /** A statement entry on the user (legs as the bridge reports them). */
  const record = (u: User, type: string, transactionId: string, legs: Array<Record<string, unknown>>) =>
    u.entries.unshift({ transactionId, type, postedAt: now(), idempotencyKey: null, legs, display: null });

  const order = (over: Record<string, unknown>) => ({
    orderId: randomUUID(),
    status: 'filled',
    type: 'market',
    side: 'buy',
    marketId: '',
    outcomeId: null,
    shares: null,
    amountSats: null,
    price: null,
    stopPrice: null,
    filledShares: null,
    averagePrice: null,
    proceedsSats: null,
    rejection: null,
    createdAt: now(),
    ...over,
  });

  const route = (method: string, path: string, q: URLSearchParams, body: any): { status: number; body: unknown } => {
    const p = path.split('/').filter(Boolean); // ['v1', ...]
    const [, a, b, c] = p;
    if (method === 'GET' && a === 'balance') {
      const allocated = [...users.values()].reduce((s, u) => s + u.availableSats, 0n);
      return { status: 200, body: { partnerId: PARTNER_ID, availableSats: treasury.toString(), lockedSats: '0', allocatedAvailableSats: allocated.toString(), allocatedLockedSats: '0', marketsSats: '0', totalSats: (treasury + allocated).toString(), subUserCount: users.size } };
    }
    if (a === 'users') {
      if (method === 'POST' && b === 'batch' && !c) {
        const list = Array.isArray(body?.users) ? body.users : null;
        if (!list || list.length === 0 || list.length > 100) return err(400, 'BAD_REQUEST', 'users must be a list of 1-100 users');
        const ids = list.map((x: { externalUserId?: unknown }) => String(x?.externalUserId ?? '').trim());
        if (ids.some((id: string) => !/^[A-Za-z0-9._:-]{1,128}$/.test(id))) return err(400, 'BAD_REQUEST', 'externalUserId is invalid');
        if (new Set(ids).size !== ids.length) return err(400, 'BAD_REQUEST', 'an externalUserId appears twice');
        const rows = list.map((x: { displayName?: string }, i: number) => {
          const id = ids[i]!;
          const existing = users.get(id);
          const u = existing ?? { externalUserId: id, displayName: x?.displayName ?? null, status: 'ACTIVE' as const, availableSats: 0n, createdAt: now(), holdings: new Map(), entries: [] };
          if (!existing) users.set(id, u);
          return { externalUserId: id, ok: true, created: !existing, displayName: u.displayName, status: u.status, createdAt: u.createdAt };
        });
        return { status: 201, body: { users: rows, created: rows.filter((r: { created: boolean }) => r.created).length, failed: 0 } };
      }
      if (method === 'POST' && !b) {
        const id = String(body?.externalUserId ?? '').trim();
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return err(400, 'BAD_REQUEST', 'externalUserId is invalid');
        const existing = users.get(id);
        if (existing) return { status: 201, body: { ...userView(existing), created: false } };
        const u: User = { externalUserId: id, displayName: body?.displayName ?? null, status: 'ACTIVE', availableSats: 0n, createdAt: now(), holdings: new Map(), entries: [] };
        users.set(id, u);
        return { status: 201, body: { ...userView(u), created: true } };
      }
      if (method === 'GET' && !b) {
        const limit = Math.min(Math.max(Number(q.get('limit') ?? 50) || 50, 1), 200);
        const all = [...users.values()];
        return { status: 200, body: { users: all.slice(0, limit).map(userView), total: all.length, limit, nextCursor: null } };
      }
      const u = b ? users.get(decodeURIComponent(b)) : undefined;
      if (!u) return err(404, 'NOT_FOUND', 'Not Found');
      if (method === 'GET' && !c) return { status: 200, body: userView(u) };
      if (method === 'POST' && (c === 'allocate' || c === 'take-back')) {
        const sats = amount(body?.amountSats);
        if (sats === null) return err(400, 'BAD_REQUEST', 'amountSats must be a positive whole number of sats');
        if (sats > maxAllocate) return err(403, c === 'allocate' ? 'PARTNER_LIMIT_MAX_ALLOCATE_SATS' : 'PARTNER_LIMIT_MAX_DEALLOCATE_SATS', `At most ${maxAllocate} sats per request`);
        const transactionId = randomUUID();
        if (c === 'allocate') {
          if (u.status === 'FROZEN') return err(403, 'SUB_USER_FROZEN', 'This user is frozen');
          if (treasury < sats) return err(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
          treasury -= sats;
          u.availableSats += sats;
          emit('balance.allocated', { externalUserId: u.externalUserId, amountSats: sats.toString(), transactionId });
          record(u, 'PARTNER_ALLOCATE', transactionId, [{ account: 'user', externalUserId: u.externalUserId, direction: 'CREDIT', amountSats: sats.toString() }, { account: 'treasury', direction: 'DEBIT', amountSats: sats.toString() }]);
        } else {
          if (u.availableSats < sats) return err(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
          u.availableSats -= sats;
          treasury += sats;
          emit('balance.deallocated', { externalUserId: u.externalUserId, amountSats: sats.toString(), transactionId });
          record(u, 'PARTNER_DEALLOCATE', transactionId, [{ account: 'user', externalUserId: u.externalUserId, direction: 'DEBIT', amountSats: sats.toString() }, { account: 'treasury', direction: 'CREDIT', amountSats: sats.toString() }]);
        }
        return { status: 201, body: { transactionId, idempotentReplay: false, kind: c, externalUserId: u.externalUserId, amountSats: sats.toString() } };
      }
      if (method === 'GET' && c === 'positions') {
        const rows = [...u.holdings.entries()]
          .filter(([, h]) => h.shares > 0)
          .map(([k, h]) => {
            const [marketId, outcomeId] = k.split('|') as [string, string];
            const m = markets.get(marketId);
            const price = m?.outcomes.find((x) => x.outcomeId === outcomeId)?.price ?? null;
            const value = price === null ? null : Math.floor(h.shares * price);
            const cost = Math.round(h.costSats);
            return {
              marketId,
              outcomeId,
              shares: h.shares,
              costBasisSats: String(cost),
              averagePrice: h.shares > 0 ? Math.round((h.costSats / h.shares) * 10_000) / 10_000 : null,
              boughtSats: String(h.boughtSats),
              soldSats: String(h.soldSats),
              marketResolved: m?.status === 'resolved' || m?.status === 'voided',
              lastTradeAt: h.lastTradeAt,
              currentPrice: price,
              valueSats: value === null ? null : String(value),
              pnlSats: value === null ? null : String(value - cost),
              pnlPercent: value === null || cost === 0 ? null : Math.round(((value - cost) / cost) * 10_000) / 100,
              winner: m?.status === 'resolved' && m.winningOutcomeId ? m.winningOutcomeId === outcomeId : null,
            };
          });
        return { status: 200, body: { positions: rows, page: 1, limit: 50, total: rows.length, hasMore: false } };
      }
      // no resting orders in test mode; without marketId the bridge answers a page
      if (method === 'GET' && c === 'orders') return { status: 200, body: q.get('marketId') ? { orders: [] } : { orders: [], page: Number(q.get('page') ?? 1) || 1, limit: Number(q.get('limit') ?? 50) || 50, total: 0, hasMore: false } };
      if (method === 'GET' && c === 'transactions') {
        const limit = Math.min(Math.max(Number(q.get('limit') ?? 50) || 50, 1), 200);
        return { status: 200, body: { entries: u.entries.slice(0, limit), nextCursor: null } };
      }
    }
    if (a === 'markets') {
      if (method === 'POST' && !b) return { status: 201, body: { ...marketView(addMarket(body ?? {})), funded: true } };
      if (method === 'GET' && !b) {
        const status = q.get('status') ?? 'all';
        const sort = q.get('sort') ?? 'newest';
        const text = (q.get('q') ?? '').toLowerCase();
        const ended = (m: Market) => !!m.endTime && Date.parse(m.endTime) <= Date.now();
        let list = [...markets.values()].filter(
          (m) =>
            (status === 'all' || (status === 'open' && !final(m)) || (status === 'resolved' && m.status === 'resolved') || (status === 'voided' && m.status === 'voided') || (status === 'closed' && !final(m) && ended(m))) &&
            (!q.get('category') || m.categories.includes(q.get('category')!)) &&
            (!q.get('type') || m.type === q.get('type')) &&
            (!q.get('pricing') || m.pricing === q.get('pricing')) &&
            (!text || m.title.toLowerCase().includes(text)),
        );
        if (sort === 'ending') list = list.filter((m) => m.status === 'open' && !ended(m) && m.endTime).sort((x, y) => Date.parse(x.endTime!) - Date.parse(y.endTime!));
        else if (sort === 'volume') list.sort((x, y) => Number(y.volumeSats - x.volumeSats));
        else if (sort === 'traders') list.sort((x, y) => y.traders.size - x.traders.size);
        else list.reverse();
        const limit = Math.min(Math.max(Number(q.get('limit') ?? 50) || 50, 1), 200);
        return { status: 200, body: { markets: list.slice(0, limit).map(marketView), nextCursor: null } };
      }
      const m = b ? markets.get(b) : undefined;
      if (!m) return err(404, 'NOT_FOUND', 'Not Found');
      if (method === 'GET' && !c) return { status: 200, body: marketView(m) };
      if (method === 'GET' && c === 'prices') return { status: 200, body: pricesOf(m) };
      if (method === 'GET' && c === 'chart') {
        const period = q.get('period') ?? '1d';
        const t = Math.floor(Date.now() / 1000);
        const points = m.outcomes.flatMap((x) => [t - 3600, t].map((time) => ({ outcomeId: x.outcomeId, time, price: x.price, open: x.price, high: x.price, low: x.price, close: x.price })));
        return { status: 200, body: { marketId: m.marketId, period, points } };
      }
      if (method === 'GET' && c === 'quote') {
        const outcome = m.outcomes.find((x) => x.outcomeId === q.get('outcomeId'));
        if (!outcome) return err(404, 'NOT_FOUND', 'Outcome not found');
        if (q.get('side') === 'sell') {
          // fixed price, no fees: s shares pay floor(s x p); by amount, the fewest shares that pay it
          const want = amount(q.get('amountSats'));
          const given = Number(q.get('shares'));
          if ((want === null) === !(Number.isSafeInteger(given) && given > 0)) return err(400, 'BAD_REQUEST', 'side=sell takes amountSats or shares');
          const shares = want !== null ? sharesForAtLeast(want, outcome.price) : given;
          const gross = Math.floor(shares * outcome.price);
          return {
            status: 200,
            body: { marketId: m.marketId, outcomeId: outcome.outcomeId, side: 'sell', amountSats: String(gross), shares, grossSats: String(gross), feeSats: '0', averagePrice: outcome.price, price: outcome.price, priceImpact: 0, fromBookShares: 0, fromCurveShares: shares },
          };
        }
        const sats = amount(q.get('amountSats'));
        if (sats === null) return err(400, 'BAD_REQUEST', 'amountSats must be a positive whole number of sats');
        // fixed price, no fees in test mode
        const shares = Math.floor(Number(sats) / outcome.price);
        const cost = Math.floor(shares * outcome.price);
        return {
          status: 200,
          body: { marketId: m.marketId, outcomeId: outcome.outcomeId, side: 'buy', amountSats: sats.toString(), shares, costSats: String(cost), feeSats: '0', totalSats: String(cost), averagePrice: shares ? cost / shares : null, price: outcome.price, priceImpact: 0, fromBookShares: 0, fromCurveShares: shares, maxPayoutSats: String(shares) },
        };
      }
      // Market states (admin scopes on the real bridge): pause, resume, resolve, void. A voided
      // market is `voided` with no winning outcome, as the bridge answers.
      if (method === 'POST' && (c === 'pause' || c === 'resume')) {
        if (final(m)) return alreadyResolved();
        m.status = c === 'pause' ? 'paused' : 'open';
        return { status: 200, body: marketView(m) };
      }
      if (method === 'POST' && (c === 'resolve' || c === 'void')) {
        if (final(m)) return alreadyResolved();
        const winner = c === 'resolve' ? m.outcomes.find((x) => x.outcomeId === body?.winningOutcomeId) : undefined;
        if (c === 'resolve' && !winner) return err(400, 'BAD_REQUEST', 'winningOutcomeId must be one of the market outcomes');
        m.status = winner ? 'resolved' : 'voided';
        m.winningOutcomeId = winner?.outcomeId ?? null;
        m.resolvedAt = now();
        if (winner) for (const x of m.outcomes) x.price = x === winner ? 1 : 0;
        for (const u of users.values()) {
          for (const [k, h] of u.holdings) {
            if (!k.startsWith(`${m.marketId}|`) || h.shares <= 0) continue;
            const outcomeId = k.slice(m.marketId.length + 1);
            // resolve: a winning share pays 1 sat minus the win fee and the 1 sat payout fee;
            // void: the stake (cost basis) back
            const paid = winner
              ? outcomeId === winner.outcomeId
                ? Math.max(0, h.shares - Math.floor((h.shares * (m.fees.winBps ?? 0)) / 10_000) - 1)
                : 0
              : Math.max(0, Math.round(h.costSats));
            if (paid <= 0) continue;
            u.availableSats += BigInt(paid);
            record(u, winner ? 'RESOLUTION_PAYOUT' : 'REFUND', randomUUID(), [
              { account: 'user', externalUserId: u.externalUserId, direction: 'CREDIT', amountSats: String(paid) },
              { account: 'market', marketId: m.marketId, direction: 'DEBIT', amountSats: String(paid) },
            ]);
            emit(winner ? 'payout.credited' : 'trade.refunded', { externalUserId: u.externalUserId, marketId: m.marketId, outcomeId, amountSats: String(paid) });
          }
        }
        emit(winner ? 'market.resolved' : 'market.voided', { marketId: m.marketId, winningOutcomeId: m.winningOutcomeId });
        return { status: 200, body: marketView(m) };
      }
      if (method === 'GET' && c === 'orderbook') return { status: 200, body: { marketId: m.marketId, outcomeId: q.get('outcomeId') ?? '', bids: [], asks: [], sequence: 0 } };
      if (method === 'GET' && c === 'trades') return { status: 200, body: { trades: m.trades.slice(0, Number(q.get('limit') ?? 50) || 50), nextCursor: null } };
    }
    if (method === 'GET' && a === 'categories' && !b) {
      const counts = new Map<string, { marketCount: number; openMarketCount: number }>();
      for (const m of markets.values()) {
        for (const slug of m.categories) {
          const c = counts.get(slug) ?? { marketCount: 0, openMarketCount: 0 };
          c.marketCount++;
          if (!final(m)) c.openMarketCount++;
          counts.set(slug, c);
        }
      }
      const categories = [...counts].map(([slug, c]) => ({ slug, ...c })).sort((x, y) => y.openMarketCount - x.openMarketCount || x.slug.localeCompare(y.slug));
      return { status: 200, body: { categories } };
    }
    if (method === 'GET' && a === 'prices' && !b) {
      const ids = String(q.get('marketIds') ?? '').split(',');
      return { status: 200, body: { prices: ids.map((id) => markets.get(id)).filter((m): m is Market => !!m).map(pricesOf) } };
    }
    if (method === 'POST' && a === 'trades') {
      const u = users.get(String(body?.externalUserId));
      const m = markets.get(String(body?.marketId));
      if (!u || !m) return err(404, 'NOT_FOUND', 'Not Found');
      if (m.status !== 'open') return err(409, 'MARKET_NOT_OPEN', 'The market is not open for trading');
      if (u.status === 'FROZEN') return err(403, 'SUB_USER_FROZEN', 'This user is frozen');
      const outcome = m.outcomes.find((x) => x.outcomeId === body?.outcomeId);
      if (!outcome) return err(404, 'NOT_FOUND', 'Outcome not found');
      const key = `${m.marketId}|${outcome.outcomeId}`;
      const h = u.holdings.get(key) ?? { shares: 0, costSats: 0, boughtSats: 0, soldSats: 0, lastTradeAt: now() };
      let placed: Record<string, unknown>;
      if (body.side === 'buy') {
        const sats = amount(body.amountSats);
        if (sats === null) return err(400, 'BAD_REQUEST', 'amountSats must be a positive whole number of sats');
        if (u.availableSats < sats) return err(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
        // one share pays 1 sat if it wins: n sats at price p buy floor(n / p) shares
        const shares = Math.floor(Number(sats) / outcome.price);
        u.availableSats -= sats;
        h.shares += shares;
        h.costSats += Number(sats);
        h.boughtSats += Number(sats);
        m.volumeSats += sats;
        placed = { amountSats: sats.toString(), shares, filledShares: shares, averagePrice: outcome.price };
      } else {
        const want = body.amountSats === undefined ? null : amount(body.amountSats);
        if (body.amountSats !== undefined && want === null) return err(400, 'BAD_REQUEST', 'amountSats must be a positive whole number of sats');
        const shares = want !== null ? sharesForAtLeast(want, outcome.price) : Number(body.shares);
        if (!Number.isSafeInteger(shares) || shares < 1) return err(400, 'BAD_REQUEST', 'shares must be a positive whole number');
        if (h.shares < shares) return err(400, 'BAD_REQUEST', 'Not enough shares');
        const proceeds = Math.floor(shares * outcome.price);
        h.costSats -= h.shares > 0 ? (h.costSats * shares) / h.shares : 0;
        h.shares -= shares;
        h.soldSats += proceeds;
        u.availableSats += BigInt(proceeds);
        m.volumeSats += BigInt(proceeds);
        placed = { shares, filledShares: shares, averagePrice: outcome.price, proceedsSats: String(proceeds) };
      }
      h.lastTradeAt = now();
      u.holdings.set(key, h);
      m.traders.add(u.externalUserId);
      const transactionId = randomUUID();
      const moved = String(placed.amountSats ?? placed.proceedsSats);
      record(u, body.side === 'buy' ? 'BUY_SHARE' : 'SELL_SHARE', transactionId, [
        { account: 'user', externalUserId: u.externalUserId, direction: body.side === 'buy' ? 'DEBIT' : 'CREDIT', amountSats: moved },
        { account: 'market', marketId: m.marketId, direction: body.side === 'buy' ? 'CREDIT' : 'DEBIT', amountSats: moved },
      ]);
      const result = order({ side: body.side, marketId: m.marketId, outcomeId: outcome.outcomeId, ...placed });
      // the bridge's trade record: what was paid or received and its breakdown (no fees here)
      const cost = Math.ceil(Number(placed.shares) * outcome.price - 1e-9);
      const sats = body.side === 'buy'
        ? { amountSats: moved, stakeSats: moved, costSats: String(cost), feeSats: '0', remainderSats: String(Math.max(0, Number(moved) - cost)), refundSats: '0' }
        : { amountSats: moved, proceedsSats: moved, feeSats: '0', grossSats: moved };
      m.trades.unshift({ tradeId: transactionId, side: body.side, outcomeId: outcome.outcomeId, externalUserId: u.externalUserId, shares: String(placed.shares), price: outcome.price, ...sats, createdAt: now() });
      emit('trade.filled', { externalUserId: u.externalUserId, marketId: m.marketId, side: body.side, kind: 'market', transactionId, orderId: result.orderId, shares: String(placed.shares), ...(body.side === 'buy' ? { amountSats: moved, stakeSats: moved } : { proceedsSats: moved }) });
      return { status: 201, body: { accepted: true, order: result } };
    }
    if (method === 'GET' && a === 'events' && !b) {
      const after = Number(q.get('after') ?? '0');
      const limit = Math.min(Math.max(Number(q.get('limit') ?? 100) || 100, 1), 500);
      const page = events.filter((e) => Number(e.cursor) > after).slice(0, limit);
      return { status: 200, body: { events: page, nextCursor: page.at(-1)?.cursor ?? String(after), hasMore: page.length === limit } };
    }
    if (a === 'webhook' && !b) {
      if (method === 'PUT') webhook = { url: body?.url ?? webhook.url, enabled: body?.enabled ?? true };
      return { status: 200, body: { ...webhook, disabledReason: null, failingSince: null, lastError: null, signingPublicKey: 'test-mode' } };
    }
    return err(404, 'NOT_FOUND', 'Not available in test mode');
  };

  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    const idem = headers['idempotency-key'] ?? null;
    const raw = init.body ? String(init.body) : '';
    const body = raw ? JSON.parse(raw) : undefined;
    let r: { status: number; body: unknown };
    if (idem && method !== 'GET') {
      const fingerprint = `${method} ${u.pathname} ${raw}`;
      const seen = replays.get(idem);
      if (seen) {
        r = seen.fingerprint === fingerprint
          ? { status: seen.status, body: typeof seen.body === 'object' && seen.body ? { ...(seen.body as object), idempotentReplay: true } : seen.body }
          : err(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for another request');
      } else {
        r = route(method, u.pathname, u.searchParams, body);
        if (r.status < 500) replays.set(idem, { ...r, fingerprint });
      }
    } else {
      r = route(method, u.pathname, u.searchParams, body);
    }
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    /** Test helpers. */
    freezeUser(externalUserId: string, frozen = true) {
      const u = users.get(externalUserId);
      if (u) u.status = frozen ? 'FROZEN' : 'ACTIVE';
    },
    events: () => [...events],
  };
}

/** The fewest whole shares whose sale at price p pays at least `sats` (test mode: no fees). */
function sharesForAtLeast(sats: bigint, p: number): number {
  let s = Math.max(1, Math.ceil(Number(sats) / p));
  while (s > 1 && Math.floor((s - 1) * p) >= Number(sats)) s--;
  while (Math.floor(s * p) < Number(sats)) s++;
  return s;
}
