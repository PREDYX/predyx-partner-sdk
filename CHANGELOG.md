# Changelog

All notable changes to `@predyxcom/partner-sdk`. Versions follow the policy in
[README.md](README.md#versioning) (semantic versioning).

## 1.0.2 (2026-12-07)

The partner treasury moves from Lightning to Spark. The partner connects its own Spark wallet in
the panel; deposits come only from that wallet and withdrawals go only to it.

- `Withdrawal`: `bolt11` is replaced by `destination`, the Spark address paid (the connected
  wallet). `reserveSats` is always `"0"`.
- `DepositInvoice.payRequest` is a Spark invoice (not Lightning) that only the connected wallet
  can pay; `POST /v1/deposits` answers `400` until a wallet is connected.
- Released as a patch on purpose: removing `bolt11` from the answer breaks strict response
  validation (`openapi:diff` reports it), but no partner was integrated when it shipped.

## 1.0.1 (2026-12-02)

- Test mode: a voided market now has `status: 'voided'` (it said `resolved` with no winner), as the
  bridge answers; `voided` markets count as finished in lists and positions.
- Package metadata: `bin` path normalised (no change to the `predyx` command).
- README: security reports go to support@predyx.com.

## 1.0.0 (2026-12-02)

First public release, for the Predyx partner API v1 (`https://bridge.predyx.com/v1`, contract in
`openapi/partner-api.v1.yaml`).

### Client

- `PredyxClient`: Ed25519 request signing (fresh timestamp and nonce per attempt),
  `Idempotency-Key` on money and create calls (generated when not given, kept across retries;
  8–128 of `A-Z a-z 0-9 . _ : -`), safe retries (reads and keyed writes; network errors, 429,
  502–504), `PredyxApiError` with the API's error code, typed calls for every v1 route.
- Clock offset: keep your server clock in sync with NTP. When the API answers `401 stale_timestamp`
  (more than 60 s off) it returns its own time; the client learns the offset, signs the request
  once more with the same `Idempotency-Key` (money never moves twice) and applies the offset to
  later requests (`client.clockOffsetMs`). Offsets over one hour are not corrected.
- `generateKeyPair()` and the `predyx keygen` CLI: writes the private key PEM (mode 0600 where the
  OS supports it, never overwrites without `--force`) and prints the public key for the partner
  panel.
- `DisplayUnit`: show amounts in your own unit, integer arithmetic only.

### Requests are validated strictly

Every request is checked against the contract. An unknown body field, a wrong type, a missing
required field, an unknown or repeated query parameter, or a malformed path id answers `400`:
`{"error":"invalid_request","message":"Unknown field: maxPrice","details":[{"in":"body","path":"/maxPrice","rule":"unknown_field"}]}`.
`openapi/partner-request-schemas.ts` and `openapi/partner-request-validator.ts` let you run the
same check before sending.

### Trading rules the API enforces

- A market buy spends at least 100 sats; a limit or stop order is at least 100 shares.
- `maxSlippageBps` is 0–500 (default 200).
- Limit and stop orders need an order-book (`clob`) market.
- A `multiple` market with `pricing: clob` needs an outcome titled exactly
  `Other / None of the above`.
- `markets.collect()` applies to LMSR markets only.
- `429 MARKET_BUSY` on trades and orders when a market's queue is backed up (nothing placed; retry
  after `retryAfterMs`); `409` on resolve / void while trades are still settling.
- `fixedTradeFeeSats` on `POST /v1/markets` (0–1000, default 1): the fixed fee on every trade and
  winning payout line, set at creation only.

### Positions, events, money

- Positions carry `currentPrice`, `valueSats`, `pnlSats`, `pnlPercent` and `winner`.
- Events: `events.list()` and `events.iterate()` from a cursor, `verifyWebhook()` for webhook
  deliveries, `openEventStream()` for the live stream (bring your own `socket.io-client`).
- Withdrawals are read-only in the API (`withdrawals.list()`, `withdrawals.get()`). A withdrawal
  is requested only in the partner panel, with a second factor, so a leaked API key cannot move
  money out.
- Market images (`imageUrl`) are your own links, stored as given; `PATCH` with `imageUrl: ''`
  removes the image.

### UI kit backend and test mode

- `createHandler({ client, getUserId })` (framework-neutral) and `expressHandler(...)` /
  `client.handler(...)` middleware, with no dependency on Express. The user always comes from your
  session, never the browser. Order locks in `GET <mount>/me/transactions` carry `lockedSats`.
- `createTestBridge()`: an in-memory bridge for tests with real units (one share pays 1 sat), sample
  markets (`sampleMarkets: false` to start empty), pause / resume / resolve / void with payouts and
  events, positions with value and P/L.
