/**
 * Every non-2xx answer becomes a PredyxApiError. `code` is the service's code when there is one
 * (e.g. PARTNER_LIMIT_MAX_ALLOCATE_SATS, SUB_USER_FROZEN), else the bridge's (invalid_signature,
 * scope_denied, rate_limited, ...). Bridge 404, 429 and 503 answers are generic on purpose.
 */
export class PredyxApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly body: unknown;
  readonly requestId: string | null;

  constructor(status: number, body: unknown, requestId: string | null) {
    const b = (body && typeof body === 'object' ? body : {}) as { code?: unknown; error?: unknown; message?: unknown };
    const code = typeof b.code === 'string' ? b.code : typeof b.error === 'string' ? b.error : null;
    const message = Array.isArray(b.message) ? b.message.join('; ') : typeof b.message === 'string' ? b.message : code ?? `HTTP ${status}`;
    super(`Predyx API ${status}: ${message}`);
    this.name = 'PredyxApiError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.requestId = requestId;
  }

  /** A limit refusal (partner limit or bridge rate limit). */
  get isLimit(): boolean {
    return this.status === 429 || (this.code ?? '').startsWith('PARTNER_LIMIT_');
  }

  /** Worth retrying later with the same Idempotency-Key. */
  get isRetryable(): boolean {
    return this.status === 429 || this.status === 502 || this.status === 503 || this.status === 504;
  }
}

/** The request never got an answer (network error or timeout). Safe to retry with the same key. */
export class PredyxNetworkError extends Error {
  readonly cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'PredyxNetworkError';
    this.cause = cause;
  }
}
