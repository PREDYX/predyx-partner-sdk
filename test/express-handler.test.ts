import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { expressHandler, generateKeyPair, PredyxClient, type Middleware } from '../src/index.ts';

const KEY_ID = 'pk_0123456789abcdef01234567';
const MARKET = '11111111-2222-4333-8444-555555555555';

/** A stand-in bridge that records what the SDK sent. */
const seen: Array<{ method: string; uri: string; body: unknown; idem: string | null }> = [];
const fetchStub = (async (url: string, init: RequestInit) => {
  const u = new URL(url);
  const headers = init.headers as Record<string, string>;
  seen.push({ method: init.method!, uri: u.pathname + u.search, body: init.body ? JSON.parse(String(init.body)) : undefined, idem: headers['idempotency-key'] ?? null });
  if (u.pathname === '/v1/orders') return new Response(JSON.stringify({ code: 'SUB_USER_FROZEN', message: 'This user is frozen', partnerId: 'p_secret' }), { status: 403 });
  return new Response(JSON.stringify({ ok: true, path: u.pathname }), { status: u.pathname === '/v1/trades' ? 202 : 200 });
}) as typeof fetch;

const predyx = new PredyxClient({ keyId: KEY_ID, privateKey: generateKeyPair().privateKeyPem, fetch: fetchStub });

type SessionReq = IncomingMessage & { session?: { userId?: string }; body?: unknown };

/**
 * A minimal Connect-like app: app.use(path, mw) strips the mount path from req.url, the way
 * Express and Connect do; an optional JSON body parser runs first.
 */
function app(mount: string, mw: Middleware<SessionReq>, opts: { parseJson?: boolean } = {}): Server {
  return createServer((req: SessionReq, res: ServerResponse) => {
    // The "session": a header stands in for the partner's cookie session.
    const user = req.headers['x-test-user'];
    req.session = typeof user === 'string' ? { userId: user } : {};
    const next = (err?: unknown) => {
      res.statusCode = err ? 500 : 404;
      res.end(err ? 'next(err)' : 'next()');
    };
    if (!req.url?.startsWith(`${mount}/`) && req.url !== mount) return next();
    const run = () => {
      req.url = req.url!.slice(mount.length) || '/';
      void mw(req, res, next);
    };
    if (!opts.parseJson) return run();
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => {
      req.body = text ? JSON.parse(text) : {};
      run();
    });
  });
}

async function start(server: Server): Promise<string> {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('express-style middleware (client.handler / expressHandler)', () => {
  const servers: Server[] = [];
  let plain = '';
  let parsed = '';
  let unmountedBase = '';
  before(async () => {
    // The line from the sales material: app.use('/predyx', predyx.handler({ getUserId: (req) => req.session.userId }))
    const mw = predyx.handler<SessionReq>({ getUserId: (req) => req.session?.userId });
    servers.push(app('/predyx', mw), app('/predyx', mw, { parseJson: true }));
    // Not mounted: the route sees the full path and the prefix is stripped by the option.
    const unmounted = expressHandler<SessionReq>({ client: predyx, getUserId: (req) => req.session?.userId, stripPrefix: '/api/predyx', allowTrading: false });
    servers.push(
      createServer((req: SessionReq, res) => {
        req.session = { userId: 'carol' };
        void unmounted(req, res);
      }),
    );
    [plain, parsed, unmountedBase] = (await Promise.all(servers.map(start))) as [string, string, string];
  });
  after(() => servers.forEach((s) => s.close()));

  const call = (base: string, method: string, path: string, opts: { user?: string; body?: string; headers?: Record<string, string> } = {}) =>
    fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(opts.user ? { 'x-test-user': opts.user } : {}), ...(opts.headers ?? {}) },
      body: opts.body,
    }).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), body: await r.json().catch(() => null) }));

  it('serves reads under the mount path, with the query passed through', async () => {
    seen.length = 0;
    const r = await call(plain, 'GET', `/predyx/markets/${MARKET}/chart?period=1w&junk=1`);
    assert.equal(r.status, 200);
    assert.match(r.type ?? '', /application\/json/);
    assert.equal(r.cache, 'no-store');
    assert.equal(seen[0]!.uri, `/v1/markets/${MARKET}/chart?period=1w`);
    const me = await call(plain, 'GET', '/predyx/me/positions?status=open', { user: 'alice' });
    assert.equal(me.status, 200);
    assert.equal(seen[1]!.uri, '/v1/users/alice/positions?status=open');
  });

  it('takes the user from the session, never from the browser, with or without a body parser', async () => {
    for (const base of [plain, parsed]) {
      seen.length = 0;
      const body = JSON.stringify({ externalUserId: 'mallory', marketId: MARKET, outcomeId: 'o1', side: 'buy', amountSats: 1000 });
      const r = await call(base, 'POST', '/predyx/trades', { user: 'alice', body, headers: { 'idempotency-key': 'idem-ui-000001' } });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      assert.equal(seen[0]!.method, 'POST');
      assert.equal((seen[0]!.body as { externalUserId: string }).externalUserId, 'alice');
      assert.equal(seen[0]!.idem, 'idem-ui-000001');
    }
  });

  it('answers 401 without a session user, 404 off the list, and hides internal error fields', async () => {
    assert.equal((await call(plain, 'GET', '/predyx/me')).status, 401);
    assert.equal((await call(plain, 'POST', '/predyx/users/alice/allocate', { user: 'alice', body: '{}' })).status, 404);
    assert.equal((await call(plain, 'GET', '/predyx/balance', { user: 'alice' })).status, 404);
    const r = await call(plain, 'POST', '/predyx/orders', { user: 'alice', body: '{}' });
    assert.deepEqual(r, { status: 403, type: 'application/json; charset=utf-8', cache: 'no-store', body: { error: 'SUB_USER_FROZEN', message: 'This user is frozen' } });
  });

  it('refuses malformed and oversized bodies when it reads the stream itself', async () => {
    assert.deepEqual((await call(plain, 'POST', '/predyx/trades', { user: 'alice', body: '{nope' })).body, { error: 'invalid_json' });
    const big = JSON.stringify({ pad: 'x'.repeat(20_000) });
    const r = await call(plain, 'POST', '/predyx/trades', { user: 'alice', body: big });
    assert.equal(r.status, 413);
  });

  it('strips a configured prefix when not mounted, and honours allowTrading: false', async () => {
    seen.length = 0;
    const r = await call(unmountedBase, 'GET', '/api/predyx/me');
    assert.equal(r.status, 200);
    assert.equal(seen[0]!.uri, '/v1/users/carol');
    assert.equal((await call(unmountedBase, 'POST', '/api/predyx/trades', { body: '{}' })).status, 404);
  });

  it('passes unexpected failures to next(err)', async () => {
    const mw = expressHandler({ client: predyx, getUserId: () => 'x' });
    let passed: unknown;
    const res = {
      statusCode: 0,
      setHeader: () => {
        throw new Error('socket gone');
      },
      end: () => undefined,
    };
    await mw({ method: 'GET', url: '/me', headers: {} }, res, (e) => (passed = e));
    assert.match(String(passed), /socket gone/);
  });

  it('takes the same cacheMs option as createHandler', async () => {
    const res = () => ({ statusCode: 0, setHeader: () => undefined, end: () => undefined });
    const reads = async (cacheMs: number | undefined) => {
      const mw = expressHandler({ client: predyx, getUserId: () => null, ...(cacheMs === undefined ? {} : { cacheMs }) });
      seen.length = 0;
      for (let i = 0; i < 3; i++) await mw({ method: 'GET', url: `/markets/${MARKET}/prices`, headers: {} }, res());
      return seen.length;
    };
    assert.equal(await reads(undefined), 1, 'default: shared for 2 s');
    assert.equal(await reads(0), 3, 'cacheMs: 0 sends every read');
  });
});
