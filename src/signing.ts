import { createHash, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * Request signature v1, the same one bridge-auth verifies (bridge-auth/src/canonical.ts).
 * The partner's backend signs, with its Ed25519 private key, the UTF-8 bytes of:
 *
 *   PREDYX-V1\n<METHOD>\n<path and query as sent>\n<unix seconds>\n<nonce>\n<sha256 hex of body>\n<Idempotency-Key or empty>
 */
export const SIGNATURE_VERSION = 'PREDYX-V1';

export const HEADERS = {
  keyId: 'x-predyx-key-id',
  timestamp: 'x-predyx-timestamp',
  nonce: 'x-predyx-nonce',
  contentSha256: 'x-predyx-content-sha256',
  signature: 'x-predyx-signature',
  idempotencyKey: 'idempotency-key',
} as const;

export interface SignInput {
  keyId: string;
  privateKey: KeyObject;
  method: string;
  pathAndQuery: string;
  body?: string | Uint8Array;
  idempotencyKey?: string;
  nowSeconds?: number;
  nonce?: string;
}

export function canonicalString(p: {
  method: string;
  pathAndQuery: string;
  timestamp: string;
  nonce: string;
  contentSha256: string;
  idempotencyKey: string;
}): string {
  return [SIGNATURE_VERSION, p.method.toUpperCase(), p.pathAndQuery, p.timestamp, p.nonce, p.contentSha256.toLowerCase(), p.idempotencyKey].join('\n');
}

/** Headers for one request. A fresh nonce every call: never reuse the result. */
export function signRequest(input: SignInput): Record<string, string> {
  const body = input.body === undefined ? new Uint8Array(0) : typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : input.body;
  const contentSha256 = createHash('sha256').update(body).digest('hex');
  const timestamp = String(input.nowSeconds ?? Math.floor(Date.now() / 1000));
  const nonce = input.nonce ?? randomBytes(18).toString('base64url');
  const idempotencyKey = input.idempotencyKey ?? '';
  const message = canonicalString({ method: input.method, pathAndQuery: input.pathAndQuery, timestamp, nonce, contentSha256, idempotencyKey });
  const signature = sign(null, Buffer.from(message, 'utf8'), input.privateKey).toString('base64url');
  return {
    [HEADERS.keyId]: input.keyId,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.nonce]: nonce,
    [HEADERS.contentSha256]: contentSha256,
    [HEADERS.signature]: signature,
    ...(idempotencyKey ? { [HEADERS.idempotencyKey]: idempotencyKey } : {}),
  };
}

/** Accepts a KeyObject or a PKCS#8 PEM string; refuses anything that is not Ed25519. */
export function toPrivateKey(key: KeyObject | string): KeyObject {
  const k = typeof key === 'string' ? createPrivateKey(key) : key;
  if (k.type !== 'private' || k.asymmetricKeyType !== 'ed25519') throw new Error('the partner key must be an Ed25519 private key');
  return k;
}
