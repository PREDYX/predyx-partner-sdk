import { randomUUID } from 'node:crypto';

/**
 * Test mode (design §4.4): an in-memory stand-in for the bridge, for the partner's own tests and
 * local development. Pass `bridge.fetch` to `new PredyxClient({ fetch })`; signatures are not
 * checked, everything else follows the real contract closely enough to build against:
 * treasury balance, sub-users, allocate / take back (with the default per-request limit and
 * Idempotency-Key replay), markets, market buys and sells at a fixed price, the event feed,
 * and the webhook settings. Not simulated: fees, order book, limit orders, resolution payouts.
 */
export interface TestBridgeOptions {
  treasurySats?: bigint;
  /** Price of every outcome in test mode. Default 0.5. */
  price?: number;
  maxAllocateSats?: bigint;
}

interface User {
  externalUserId: string;
  displayName: string | null;
  status: 'ACTIVE' | 'FROZEN';
  availableSats: bigint;
  createdAt: string;
  shares: Map<string, number>;
}

export function createTestBridge(o: TestBridgeOptions = {}) {
  let treasury = o.treasurySats ?? 10_000_000n;
  const price = o.price ?? 0.5;
  const maxAllocate = o.maxAllocateSats ?? 500_000n;
  const users = new Map<string, User>();
  const markets = new Map<string, Record<string, unknown>>();
  const events: Array<{ eventId: string; cursor: string; type: string; occurredAt: string; data: Record<string, unknown> }> = [];
  const replays = new Map<string, { status: number; body: unknown; fingerprint: string }>();
  let webhook: { url: string | null; enabled: boolean } = { url: null, enabled: false };

  const emit = (type: string, data: Record<string, unknown>) =>
    events.push({ eventId: `evt_${randomUUID().replace(/-/g, '').slice(0, 24)}`, cursor: String(events.length + 1), type, occurredAt: new Date().toISOString(), data });
  const err = (status: number, code: string, message: string) => ({ status, body: { statusCode: status, code, message } });
  const amount = (v: unknown) => (/^[1-9]\d{0,15}$/.test(String(v)) ? BigInt(String(v)) : null);
  const userView = (u: User) => ({ externalUserId: u.externalUserId, displayName: u.displayName, status: u.status, availableSats: u.availableSats.toString(), lockedSats: '0', createdAt: u.createdAt });

  const route = (method: string, path: string, q: URLSearchParams, body: any): { status: number; body: unknown } => {
    const p = path.split('/').filter(Boolean); // ['v1', ...]
    const [, a, b, c] = p;
    if (method === 'GET' && a === 'balance') {
      const allocated = [...users.values()].reduce((s, u) => s + u.availableSats, 0n);
      return { status: 200, body: { availableSats: treasury.toString(), lockedSats: '0', allocatedAvailableSats: allocated.toString(), allocatedLockedSats: '0', marketsSats: '0', totalSats: (treasury + allocated).toString(), subUserCount: users.size } };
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
          const u = existing ?? { externalUserId: id, displayName: x?.displayName ?? null, status: 'ACTIVE' as const, availableSats: 0n, createdAt: new Date().toISOString(), shares: new Map() };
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
        const u: User = { externalUserId: id, displayName: body?.displayName ?? null, status: 'ACTIVE', availableSats: 0n, createdAt: new Date().toISOString(), shares: new Map() };
        users.set(id, u);
        return { status: 201, body: { ...userView(u), created: true } };
      }
      if (method === 'GET' && !b) return { status: 200, body: { users: [...users.values()].map(userView), nextCursor: null } };
      const u = b ? users.get(decodeURIComponent(b)) : undefined;
      if (!u) return err(404, 'NOT_FOUND', 'Not Found');
      if (method === 'GET' && !c) return { status: 200, body: userView(u) };
      if (method === 'POST' && (c === 'allocate' || c === 'take-back')) {
        const sats = amount(body?.amountSats);
        if (sats === null) return err(400, 'BAD_REQUEST', 'amountSats must be a positive whole number of sats');
        if (sats > maxAllocate) return err(403, c === 'allocate' ? 'PARTNER_LIMIT_MAX_ALLOCATE_SATS' : 'PARTNER_LIMIT_MAX_DEALLOCATE_SATS', `At most ${maxAllocate} sats per request`);
        if (c === 'allocate') {
          if (u.status === 'FROZEN') return err(403, 'SUB_USER_FROZEN', 'This user is frozen');
          if (treasury < sats) return err(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
          treasury -= sats;
          u.availableSats += sats;
          emit('balance.allocated', { externalUserId: u.externalUserId, amountSats: sats.toString() });
        } else {
          if (u.availableSats < sats) return err(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
          u.availableSats -= sats;
          treasury += sats;
          emit('balance.deallocated', { externalUserId: u.externalUserId, amountSats: sats.toString() });
        }
        return { status: 201, body: { transactionId: randomUUID(), idempotentReplay: false, externalUserId: u.externalUserId, amountSats: sats.toString() } };
      }
      if (method === 'GET' && c === 'positions') {
        return { status: 200, body: { positions: [...u.shares.entries()].filter(([, n]) => n > 0).map(([k, n]) => { const [marketId, outcomeId] = k.split('|'); return { marketId, outcomeId, shares: n }; }), page: 1, limit: 50, total: u.shares.size, hasMore: false } };
      }
    }
    if (a === 'markets') {
      if (method === 'POST' && !b) {
        const id = randomUUID();
        const outcomes = (body?.outcomes ?? []).map((x: { title: string }) => ({ outcomeId: randomUUID(), title: x.title, imageUrl: null, frozen: false }));
        const m = { marketId: id, title: body?.title, description: body?.description ?? null, imageUrl: null, categories: body?.categories ?? ['question'], type: body?.type ?? 'binary', pricing: body?.pricing ?? 'lmsr', status: 'open', endTime: body?.endTime ?? null, createdAt: new Date().toISOString(), outcomes, winningOutcomeId: null, volumeSats: '0', traderCount: 0, fees: { buyBps: 35, sellBps: 45, winBps: 20, limitBuyBps: 0, limitSellBps: 0, ...(body?.fees ?? {}) } };
        markets.set(id, m);
        return { status: 201, body: { ...m, funded: true } };
      }
      if (method === 'GET' && !b) return { status: 200, body: { markets: [...markets.values()], nextCursor: null } };
      const m = b ? markets.get(b) : undefined;
      if (!m) return err(404, 'NOT_FOUND', 'Not Found');
      if (method === 'GET' && !c) return { status: 200, body: m };
      if (method === 'GET' && c === 'prices') return { status: 200, body: { marketId: m.marketId, outcomes: (m.outcomes as Array<{ outcomeId: string }>).map((x) => ({ outcomeId: x.outcomeId, price })), updatedAt: null } };
    }
    if (method === 'POST' && a === 'trades') {
      const u = users.get(String(body?.externalUserId));
      const m = markets.get(String(body?.marketId));
      if (!u || !m) return err(404, 'NOT_FOUND', 'Not Found');
      if (u.status === 'FROZEN') return err(403, 'SUB_USER_FROZEN', 'This user is frozen');
      const key = `${m.marketId}|${body.outcomeId}`;
      if (body.side === 'buy') {
        const sats = amount(body.amountSats);
        if (sats === null) return err(400, 'BAD_REQUEST', 'amountSats must be a positive whole number of sats');
        if (u.availableSats < sats) return err(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
        u.availableSats -= sats;
        const shares = Math.floor(Number(sats) / 100 / price);
        u.shares.set(key, (u.shares.get(key) ?? 0) + shares);
        emit('trade.filled', { externalUserId: u.externalUserId, marketId: m.marketId, side: 'buy', kind: 'market', amountSats: sats.toString() });
      } else {
        const shares = Number(body.shares);
        if (!(shares > 0) || (u.shares.get(key) ?? 0) < shares) return err(400, 'BAD_REQUEST', 'Not enough shares');
        u.shares.set(key, (u.shares.get(key) ?? 0) - shares);
        const proceeds = BigInt(Math.floor(shares * price * 100));
        u.availableSats += proceeds;
        emit('trade.filled', { externalUserId: u.externalUserId, marketId: m.marketId, side: 'sell', kind: 'market', proceedsSats: proceeds.toString() });
      }
      return { status: 202, body: { accepted: true, order: { orderId: randomUUID(), status: 'filled' } } };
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
