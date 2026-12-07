# @predyxcom/partner-sdk

The official server-side SDK for the Predyx Partner API: run prediction markets on your own site,
with your own users and brand, on Predyx's markets, matching, ledger and settlement.

- Signs every request (Ed25519) and talks to `https://bridge.predyx.com/v1`.
- Typed calls for balances, users, markets, trades, orders, events and webhooks.
- The backend for the [Predyx UI kit](https://www.npmjs.com/package/@predyxcom/partner-ui-kit) in one line.
- An in-memory test bridge for your own tests.

A complete example site built on it (and the UI kit): **[predyx-partner-demo](https://github.com/PREDYX/predyx-partner-demo)**, runs locally in test mode without an account.

Use it only on your server: the API key's private key must never reach a browser.

Full documentation: **[partners.predyx.com/docs](https://partners.predyx.com/docs)**. The API
contract (OpenAPI 3.1) ships in this package: `openapi/partner-api.v1.yaml`.

## Install

```sh
npm install @predyxcom/partner-sdk
```

Node.js 22.18 or later. `socket.io-client` (^4.7) is needed only for the live event stream.

## Getting started

1. Apply on [partners.predyx.com](https://partners.predyx.com). While you wait for approval you
   can build against the test mode (an in-memory bridge, see "Test mode" below).
2. Request your server's outgoing IP addresses in the panel (Developers → Server addresses).
   They belong to your account and can be used once Predyx approves them.
3. Create a key pair on your server (below) and add the public key in the panel
   (Developers → API keys) with its scopes and one or more approved addresses. You get a key id
   (`pk_...`). A call from an address not chosen for the key gets `403 ip_denied`.
4. Connect your Spark wallet in the panel and fund your treasury from it, then allocate sats to your users.
5. Make your first call:

   ```ts
   import { PredyxClient } from '@predyxcom/partner-sdk';
   const predyx = new PredyxClient({ keyId: process.env.PREDYX_KEY_ID!, privateKey: process.env.PREDYX_PRIVATE_KEY! });
   console.log(await predyx.balance());
   ```

## Keys

From the command line (in a project where the SDK is installed):

```sh
npx predyx keygen --out ./predyx-private.pem     # --force to replace an existing file, --help
```

It writes the private key PEM (mode 0600 where the OS supports it; on Windows restrict the file
yourself), refuses to overwrite an existing file without `--force`, and prints the public key to
paste into the partner panel plus the next steps. Without the SDK installed, `npx predyx` would
look up an unrelated npm package named `predyx`: use `npx -p @predyxcom/partner-sdk predyx keygen`
instead.

Or in code:

```ts
import { generateKeyPair } from '@predyxcom/partner-sdk';
const { privateKeyPem, publicKey } = generateKeyPair();
// Keep privateKeyPem secret on your server. Send publicKey (32 bytes, base64url) to Predyx;
// you get back a key id (pk_...) and its scopes: balances, markets, trade, resolve.
```

## Calls

```ts
import { PredyxClient } from '@predyxcom/partner-sdk';
const predyx = new PredyxClient({ keyId: 'pk_...', privateKey: process.env.PREDYX_PRIVATE_KEY! });

await predyx.users.create({ externalUserId: 'user-42' });
await predyx.users.allocate('user-42', { amountSats: 50_000 });
const m = await predyx.markets.create({ title: 'Will it rain?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 100_000 });
await predyx.trades.create({ externalUserId: 'user-42', marketId: m.marketId, outcomeId: m.outcomes[0].outcomeId, side: 'buy', amountSats: 1_000 });
```

- Every request is signed (Ed25519, fresh timestamp and nonce per attempt).
- Money and create calls carry an `Idempotency-Key`. The client makes one if you do not pass
  `{ idempotencyKey }`; pass your own to retry safely across process restarts.
- Keep your server's clock in sync with NTP; the SDK corrects small differences itself. The
  bridge accepts timestamps within ±60 s; past that it answers `stale_timestamp` with its own
  clock, and the client learns the offset, sends the request once more (fresh nonce, same
  `Idempotency-Key`) and applies the offset from then on (`predyx.clockOffsetMs`). Offsets over
  an hour are not corrected: fix the server clock.
- Network errors, 429 and 502–504 are retried (default 2 times) only when that is safe: reads,
  and writes with an Idempotency-Key.
- Errors are `PredyxApiError` (`status`, `code`, `isLimit`, `isRetryable`). Codes such as
  `PARTNER_LIMIT_MAX_ALLOCATE_SATS`, `SUB_USER_FROZEN`, `PARTNER_NOT_ACTIVE` come from the
  service; `invalid_signature`, `scope_denied`, `ip_denied` from the bridge. Bridge 404, 429 and
  503 answers are generic on purpose.
- Amounts are strings of sats in answers. Routes and user ids are case-sensitive.
- Trades and orders are placed asynchronously: the API answers `201` with `accepted: true` and
  `order.status: "queued"`. The result arrives as `trade.filled` or `trade.rejected`, or check
  the order with `users.orders(...)`.
- Withdrawals are read-only in the API (`withdrawals.list()`, `withdrawals.get()`): they are
  requested only in the partner panel, by a person with 2FA, so a leaked API key cannot move
  money out.

## Your own unit (coin, USD, EUR)

Predyx moves sats only. Show your users another unit by converting at the edge:

```ts
import { DisplayUnit } from '@predyxcom/partner-sdk';
const mana = new DisplayUnit({ code: 'MANA', satsPerUnit: 10 });                       // fixed rate
const usd = new DisplayUnit({ code: 'USD', decimals: 2, satsPerUnit: () => myRates.satsPerUsd() }); // your rate source

const { amountSats, display } = await mana.toSats(100);   // 1000 sats, rounded down
await predyx.users.allocate('user-42', { amountSats, display }); // display goes to the statement
const shown = await mana.fromSats(balance.availableSats); // rounded down to the unit's decimals
```

Predyx publishes no rates; with USD or EUR the bitcoin price risk is yours or your users'.

## Events

`GET /v1/events` is the record; webhooks and the live stream carry the same events with the same
`eventId` and `cursor`. Store the last handled `cursor` and resume from it.

```ts
for await (const e of predyx.events.iterate({ after: lastCursor })) {
  await handle(e);          // deduplicate on e.eventId: delivery is at least once
  lastCursor = e.cursor;
}
```

### Webhooks

```ts
import { verifyWebhook } from '@predyxcom/partner-sdk';
// rawBody: the request body exactly as received (do not parse and re-serialise it first)
const event = verifyWebhook(rawBody, req.headers['predyx-signature'], { publicKey: predyxWebhookKeyPem });
```

`predyxWebhookKeyPem` is Predyx's webhook signing key: `(await predyx.webhook.get()).signingPublicKey`.
Fetch it once and keep it in your configuration.

Register with `predyx.webhook.set({ url: 'https://...' })` (https, port 443, a public host name).
Events are sent in order, one at a time; a failure is retried with growing delays and after 24 hours
of failures the webhook is turned off (events stay in `/v1/events`).

### Live stream

```ts
import { io } from 'socket.io-client';
import { openEventStream } from '@predyxcom/partner-sdk';
const stream = openEventStream({ client: predyx, keyId, privateKey, io, after: lastCursor, onEvent: handle });
```

Each (re)connect is freshly signed; after every connect the gap is read from `/v1/events`, so a
drop or a slow-consumer disconnect loses nothing. Events reach `onEvent` in order, once.

## UI kit backend

The UI kit in the browser talks to your backend, which forwards a small fixed set of calls and
decides which user they are for:

Express or Connect (no Express dependency in the SDK; works with or without `express.json()`):

```ts
app.use('/predyx', predyx.handler({ getUserId: (req) => req.session.userId }));
// same as: app.use('/predyx', expressHandler({ client: predyx, getUserId: (req) => req.session.userId }));
// not mounted with app.use(path)? pass stripPrefix: '/predyx'. Read-only UI: allowTrading: false.
```

`getUserId` gets the framework's own request. Every answer is JSON; paths outside the fixed list
get 404; unexpected failures go to `next(err)`.

Other frameworks: `createHandler` takes a framework-neutral request and returns `{ status, body }`:

```ts
import { createHandler } from '@predyxcom/partner-sdk';
const handle = createHandler({ client: predyx, getUserId: (req) => req.raw.session?.userId ?? null });
const r = await handle({ method, path: '/me/positions', query, body, headers, raw: frameworkRequest });
```

## Test mode

```ts
import { createTestBridge, PredyxClient } from '@predyxcom/partner-sdk';
const bridge = createTestBridge({ treasurySats: 1_000_000n });
const predyx = new PredyxClient({ keyId, privateKey, fetch: bridge.fetch });
```

An in-memory bridge for your tests: balances, users, allocate/take back with limits and
idempotency replay, markets, market buys and sells at a fixed price, pause / resume / resolve / void
with payouts and events, positions with value and P/L, webhook settings. Fees, the order book and
limit and stop orders are not simulated.

## Versioning

The SDK follows [semantic versioning](https://semver.org); changes are listed in
[CHANGELOG.md](CHANGELOG.md).

- Public API: what `src/index.ts` exports (functions, classes, their options and types), the
  `predyx` CLI and its options, and the supported Node versions (`engines`).
- Patch = fixes only; minor = additions that do not break existing code (new
  routes, new optional options, new fields in answers); major = anything that can break a build or
  a running integration (removed or renamed exports or options, changed defaults, a newer minimum
  Node version). A deprecated feature stays for at least one minor release before it is removed in
  the next major.
- The SDK version is separate from the API version: every SDK release talks to `/v1`. A future
  `/v2` would come with a new SDK major.
- Answers may gain fields at any time (additive); do not fail on unknown fields.

## Support and security

- Questions and integration help: [support@predyx.com](mailto:support@predyx.com), or the help
  button in the partner panel.
- Service status: [status.predyx.com](https://status.predyx.com).
- A leaked key: revoke it at once in the panel (Developers → API keys → Revoke) or use the
  emergency stop; see "Keys: rotation, leaked keys and emergency stop" in the docs.
- Security issues in the SDK or the API: [support@predyx.com](mailto:support@predyx.com). Please
  do not open a public issue for them.
