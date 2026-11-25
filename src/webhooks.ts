import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { PartnerEvent } from './types.ts';

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookVerificationError';
  }
}

export interface VerifyWebhookOptions {
  /** Predyx's webhook public key (GET /v1/webhook -> signingPublicKey), PEM or KeyObject. */
  publicKey: KeyObject | string;
  /** Oldest signature accepted, in seconds. Default 300. */
  toleranceSeconds?: number;
  now?: () => number;
}

/**
 * Checks a webhook delivery and returns its event. Pass the body exactly as received (before
 * any JSON parsing) and the `predyx-signature` header:
 *
 *   t=<unix seconds>,v1=<base64 Ed25519 signature of "<t>.<raw body>">
 *
 * Deliveries are at least once: deduplicate on `eventId`.
 */
export function verifyWebhook(rawBody: string | Uint8Array, signatureHeader: string | undefined | null, o: VerifyWebhookOptions): PartnerEvent {
  const m = /^t=(\d{1,12}),v1=([A-Za-z0-9+/]+={0,2})$/.exec(String(signatureHeader ?? '').trim());
  if (!m) throw new WebhookVerificationError('missing or malformed predyx-signature header');
  const t = Number(m[1]);
  const now = Math.floor((o.now ?? Date.now)() / 1000);
  if (Math.abs(now - t) > (o.toleranceSeconds ?? 300)) throw new WebhookVerificationError('signature timestamp outside the accepted window');
  const key = typeof o.publicKey === 'string' ? createPublicKey(o.publicKey) : o.publicKey;
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  const signed = Buffer.concat([Buffer.from(`${t}.`, 'utf8'), body]);
  let ok = false;
  try {
    ok = verify(null, signed, key, Buffer.from(m[2] ?? '', 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw new WebhookVerificationError('signature does not match');
  const parsed = JSON.parse(body.toString('utf8')) as { id: string; type: string; occurredAt: string; cursor: string; data: Record<string, unknown> };
  return { eventId: parsed.id, type: parsed.type, occurredAt: parsed.occurredAt, cursor: parsed.cursor, data: parsed.data };
}
