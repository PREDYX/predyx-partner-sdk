# Changelog

All notable changes to `@predyx/partner-sdk`. Versions follow the policy in
[README.md](README.md#versioning) (semantic versioning; while on 0.x a minor release may break).

## 0.1.0 (unreleased)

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
