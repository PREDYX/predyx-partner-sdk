# Changelog

All notable changes to `@predyx/partner-sdk`. Versions follow the policy in
[README.md](README.md#versioning) (semantic versioning; while on 0.x a minor release may break).

## 0.1.0 (unreleased)

### Markets: fixed trade fee per market (2026-12-01)

- `POST /v1/markets` accepts `fixedTradeFeeSats` (0..1000, default 1): the fixed fee in sats on every
  trade and winning payout line of the market, set at creation only. Markets return it as
  `fixedTradeFeeSats`.
- Documented: a `multiple` market with `pricing: clob` needs an outcome titled "Other / None of the
  above" (400 without it).

### UI kit handler: order locks show their amount (2026-11-30)

- `GET <mount>/me/transactions`: an order lock or release (`LIMIT_LOCK`, `LIMIT_UNLOCK`,
  `STOP_ESCROW_LOCK`, `STOP_ESCROW_UNLOCK`) now carries `lockedSats`, the amount moved between the
  user's available and locked balance (its `amountSats`, the balance change, stays `0`). When
  the bridge entry names its order (`orderId`, or `referenceType` + `referenceId`) and not its
  market, the handler finds the market from another row of the same order or from one paged
  read of the user's open orders for the whole page, never one call per row.
- Needs from the bridge (payment-service-v2, `PartnerAccountsService.listStatement`): today a
  statement entry has no order and no market, so `lockedSats` is shown but the market is not.
  Each entry must add `referenceType` and `referenceId` (the `ledger_transactions` columns; locks
  and releases are `limit_order` / `stop_order` with the order id) and `marketId`
  (`metadata->>'marketId'`; a release has none in its own metadata, so take it from the lock
  transaction with the same `reference_id`). With `marketId` the handler makes no extra read;
  with only the order it resolves open orders, and a release of a filled or cancelled order
  stays without a market.
- Test bridge (`createTestBridge`): `markets.pause`, `resume`, `resolve` and `void` work (resolve
  pays winning shares 1 sat minus the win fee and the 1 sat payout fee, void refunds the cost
  basis, both emit their events; a void comes back as `resolved` without a winner, like the
  bridge today); trades on a market that is not open fail with `MARKET_NOT_OPEN`; positions carry
  `winner`; markets carry `resolvedAt`; `GET /v1/users/{id}/orders` without `marketId` answers a
  page (`page`, `limit`, `total`, `hasMore`).
- Needs from the bridge for settled markets: `resolvedAt` on the market (the UI kit shows the
  result's date from it; without it only an end time already past is shown) and, later, status
  `voided` (the kit already treats `resolved` without a winner as voided).
- `GET <mount>/me/orders` without `marketId` (open orders in every market, `page` and `limit`)
  is listed in the handler's route list.

### Positions carry value and P/L; test mode matches the contract (2026-11-29)

- `GET /v1/users/{id}/positions`: every position now has `currentPrice`, `valueSats` (what the
  held shares are worth, valued the way Predyx values its own users' positions), `pnlSats`,
  `pnlPercent` and `winner`. Show these instead of computing shares × price yourself.
- `createTestBridge()`: real units (one share pays 1 sat if it wins: n sats at price p buy
  floor(n / p) shares; before, test mode used 100 sats per share), three sample markets
  (`sampleMarkets: false` to start empty), every answer in the documented shape, positions with
  value and P/L, recent trades, and an answer (empty or flat) for chart, order book and orders
  instead of 404.
- Market images (`imageUrl`) are the partner's own links: Predyx stores them as given, never
  copies them to its CDN and never generates an image for a partner market. `PATCH` with
  `imageUrl: ''` removes the image.

### Strict request validation (2026-11-29) — behaviour change

- Every request is now checked against `openapi/partner-api.v1.yaml`. An unknown body field, a
  wrong type, a missing required field, an unknown or repeated query parameter, or a malformed
  path id answers `400` with one shape:
  `{"error":"invalid_request","message":"Unknown field: maxPrice","details":[{"in":"body","path":"/maxPrice","rule":"unknown_field"}]}`.
- **Before, some of these were silently dropped** (unknown fields on `POST /v1/trades` and
  `POST /v1/orders`) **or ignored** (unknown query parameters, unknown fields on market and
  resolution routes). If your integration sends extra fields, they now fail instead.
- The SDK's typed calls only send fields the document defines (checked in the test suite).
- `openapi/partner-request-schemas.ts` and `openapi/partner-request-validator.ts` (generated with
  `npm run schemas`) let you run the same check yourself before sending.
### Clock offset correction (2026-11-29)

- Keep your server's clock in sync with NTP; the SDK corrects small differences itself.
- When the bridge answers `401 stale_timestamp` (timestamp more than 60 s off), the answer now
  carries the bridge's clock (`X-Predyx-Server-Time` header, `serverTime` in the body). The client
  learns the offset, sends the request once more (newly signed: fresh nonce, same
  `Idempotency-Key`, so money never moves twice) and applies the offset to later requests.
  `client.clockOffsetMs` shows the learned offset.
- An offset over one hour is not corrected: the request fails with `stale_timestamp` and a message
  that the server clock is misconfigured.

First version, for the bridge API v1 (`https://bridge.predyx.com/v1`, contract in
`openapi/partner-api.v1.yaml`, still a draft).

- Contract: `429 MARKET_BUSY` on trades and orders (market queue backed up; nothing placed,
  retry after `retryAfterMs`), `409` on resolve / void while trades are still settling.
- `PredyxClient`: Ed25519 request signing (fresh timestamp and nonce per attempt),
  `Idempotency-Key` on money and create routes (generated when not given, kept across retries),
  safe retries (reads and keyed writes; network errors, 429, 502–504), `PredyxApiError` with the
  bridge or service code, typed calls for every v1 route.
- Withdrawals are read-only in the API: `withdrawals.list()` and `withdrawals.get()` only. A
  withdrawal is requested (and cancelled) only in the partner panel, by a person with a second
  factor (2FA), so a leaked API key cannot move money out.
- Events: `events.list()` and `events.iterate()` from a cursor; `verifyWebhook()` for webhook
  deliveries; `openEventStream()` for the live stream (bring your own `socket.io-client`).
- UI kit backend: `createHandler({ client, getUserId })` (framework-neutral) and Express / Connect
  middleware `client.handler({ getUserId })` / `expressHandler({ client, getUserId })`, with no
  dependency on Express. The user always comes from the partner's session, never the browser.
- `createTestBridge()`: an in-memory bridge for tests (no fees, order book, limit orders or
  resolution).
- `DisplayUnit`: show amounts in the partner's own unit, integer arithmetic only.
- `generateKeyPair()` and the `predyx keygen` CLI: writes the private key PEM (mode 0600 where
  the OS supports it, never overwrites without `--force`) and prints the public key for the
  partner panel.
