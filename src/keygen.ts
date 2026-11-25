import { generateKeyPairSync } from 'node:crypto';

/**
 * A new Ed25519 key pair for the partner. Keep `privateKeyPem` on the partner's server only;
 * give Predyx `publicKey` (raw 32 bytes, base64url) when registering the key.
 */
export function generateKeyPair(): { privateKeyPem: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  return { privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: jwk.x };
}
