# @predyx/partner-sdk

Server-side SDK for the Predyx partner bridge API v1 (`https://bridge.predyx.com/v1`).
Status: 0.1.0, not published. The API contract is in `openapi/partner-api.v1.yaml`.

Use it only on your server: the API key's private key must never reach a browser.

## Keys

```ts
import { generateKeyPair } from '@predyx/partner-sdk';
const { privateKeyPem, publicKey } = generateKeyPair();
// Keep privateKeyPem secret on your server. Send publicKey (32 bytes, base64url) to Predyx;
// you get back a key id (pk_...) and its scopes: balances, markets, trade, resolve.
```

## Calls

```ts
import { PredyxClient } from '@predyx/partner-sdk';
const predyx = new PredyxClient({ keyId: 'pk_...', privateKey: process.env.PREDYX_PRIVATE_KEY! });

await predyx.users.create({ externalUserId: 'user-42' });
await predyx.users.allocate('user-42', { amountSats: 50_000 });
const m = await predyx.markets.create({ title: 'Will it rain?', outcomes: [{ title: 'Yes' }, { title: 'No' }], endTime: '2030-01-01T00:00:00Z', liquiditySats: 100_000 });
await predyx.trades.create({ externalUserId: 'user-42', marketId: m.marketId, outcomeId: m.outcomes[0].outcomeId, side: 'buy', amountSats: 1_000 });
```

- Every request is signed (Ed25519, fresh timestamp and nonce per attempt).
- Money and create calls carry an `Idempotency-Key`. The client makes one if you do not pass
  `{ idempotencyKey }`; pass your own to retry safely across process restarts.
- Network errors, 429 and 502–504 are retried (default 2 times) only when that is safe: reads,
  and writes with an Idempotency-Key.
- Errors are `PredyxApiError` (`status`, `code`, `isLimit`, `isRetryable`). Codes such as
  `PARTNER_LIMIT_MAX_ALLOCATE_SATS`, `SUB_USER_FROZEN`, `PARTNER_NOT_ACTIVE` come from the
  service; `invalid_signature`, `scope_denied`, `ip_denied` from the bridge. Bridge 404, 429 and
  503 answers are generic on purpose.
- Amounts are strings of sats in answers. Routes and user ids are case-sensitive.
- Trades are accepted asynchronously (202); the result arrives as `trade.filled` or
  `trade.rejected`, or check the order with `users.orders(...)`.

## Your own unit (coin, USD, EUR)

Predyx moves sats only. Show your users another unit by converting at the edge:

```ts
import { DisplayUnit } from '@predyx/partner-sdk';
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
import { verifyWebhook } from '@predyx/partner-sdk';
// rawBody: the request body exactly as received (do not parse and re-serialise it first)
const event = verifyWebhook(rawBody, req.headers['predyx-signature'], { publicKey: predyxWebhookKeyPem });
```

Register with `predyx.webhook.set({ url: 'https://...' })` (https, port 443, a public host name).
Events are sent in order, one at a time; a failure is retried with growing delays and after 24 hours
of failures the webhook is turned off (events stay in `/v1/events`).

### Live stream

```ts
import { io } from 'socket.io-client';
import { openEventStream } from '@predyx/partner-sdk';
const stream = openEventStream({ client: predyx, keyId, privateKey, io, after: lastCursor, onEvent: handle });
```

Each (re)connect is freshly signed; after every connect the gap is read from `/v1/events`, so a
drop or a slow-consumer disconnect loses nothing. Events reach `onEvent` in order, once.

## UI kit backend

The UI kit in the browser talks to your backend, which forwards a small fixed set of calls and
decides which user they are for:

```ts
import { createHandler } from '@predyx/partner-sdk';
const handle = createHandler({ client: predyx, getUserId: (req) => req.raw.session?.userId ?? null });
// Express: app.all('/predyx/*', async (req, res) => { const r = await handle({ method: req.method, path: req.params[0], query: req.query, body: req.body, headers: req.headers, raw: req }); res.status(r.status).json(r.body); });
```

## Test mode

```ts
import { createTestBridge, PredyxClient } from '@predyx/partner-sdk';
const bridge = createTestBridge({ treasurySats: 1_000_000n });
const predyx = new PredyxClient({ keyId, privateKey, fetch: bridge.fetch });
```

An in-memory bridge for your tests: balances, users, allocate/take back with limits and
idempotency replay, markets, market buys and sells at a fixed price, events, webhook settings.
Fees, the order book, limit orders and resolution are not simulated.

## Development

```
npm test            # unit tests (Node >= 22.18, runs TypeScript directly)
npm run test:contract  # every bridge route is described in the OpenAPI document
```
