/**
 * The partner's display unit (design §20). Predyx moves sats only; the partner may show its users
 * another unit (a site coin, USD, EUR). Conversion happens here, at the edge, with exact decimal
 * arithmetic (no floating point):
 *   - unit -> sats rounds DOWN to whole sats (the user never gets more than the rate allows);
 *   - sats -> unit rounds DOWN to the unit's decimals;
 *   - every money call can carry `display` (unit, amount, rate) for the statement; the sats amount
 *     is what counts.
 * Predyx publishes no exchange rates: for a moving rate the partner passes its own source.
 */
export interface DisplayUnitOptions {
  /** 1–10 letters or digits, e.g. MANA, USD. */
  code: string;
  /** Decimals shown to users. Default 0. */
  decimals?: number;
  /** Sats per one unit: a fixed decimal (string or number) or the partner's rate source. */
  satsPerUnit: string | number | (() => string | number | Promise<string | number>);
  /** How long a rate from the source is reused. Default 30 s. */
  cacheMs?: number;
  now?: () => number;
}

export interface DisplayAmount {
  unit: string;
  amount: string;
  satsPerUnit: string;
}

const RATE_SCALE = 12; // the server accepts up to 12 decimals in satsPerUnit
const AMOUNT_SCALE = 8; // ... and up to 8 in amount

/** "12.345" -> 12345n at scale 3. */
function parseDecimal(v: string | number, what: string): { n: bigint; scale: number } {
  const s = typeof v === 'number' ? numberToPlain(v) : v.trim();
  const m = /^(\d{1,18})(?:\.(\d{1,18}))?$/.exec(s);
  if (!m) throw new Error(`${what} must be a non-negative decimal`);
  const frac = m[2] ?? '';
  return { n: BigInt(m[1]! + frac), scale: frac.length };
}

function numberToPlain(v: number): string {
  if (!Number.isFinite(v) || v < 0) throw new Error('rate must be a non-negative finite number');
  // Up to 12 decimals, no exponent notation.
  return v.toFixed(RATE_SCALE).replace(/\.?0+$/, '');
}

/** n at `scale` -> string, cut (not rounded) to at most `maxScale` decimals, trailing zeros dropped. */
function formatDecimal(n: bigint, scale: number, maxScale: number): string {
  let value = n;
  let sc = scale;
  if (sc > maxScale) {
    value = value / 10n ** BigInt(sc - maxScale);
    sc = maxScale;
  }
  const digits = value.toString().padStart(sc + 1, '0');
  const int = digits.slice(0, digits.length - sc);
  const frac = sc ? digits.slice(digits.length - sc).replace(/0+$/, '') : '';
  return frac ? `${int}.${frac}` : int;
}

export class DisplayUnit {
  readonly code: string;
  readonly decimals: number;
  private readonly source: DisplayUnitOptions['satsPerUnit'];
  private readonly cacheMs: number;
  private readonly now: () => number;
  private cached: { rate: string; at: number } | null = null;

  constructor(o: DisplayUnitOptions) {
    if (!/^[A-Za-z0-9]{1,10}$/.test(o.code)) throw new Error('code must be 1-10 letters or digits');
    this.code = o.code.toUpperCase();
    this.decimals = Math.max(0, Math.min(8, Math.floor(o.decimals ?? 0)));
    this.source = o.satsPerUnit;
    this.cacheMs = o.cacheMs ?? 30_000;
    this.now = o.now ?? Date.now;
    if (typeof o.satsPerUnit !== 'function') this.cached = { rate: this.checkRate(o.satsPerUnit), at: Infinity };
  }

  /** The rate in force (sats per unit), as a decimal string. */
  async rate(): Promise<string> {
    if (this.cached && (this.cached.at === Infinity || this.now() - this.cached.at < this.cacheMs)) return this.cached.rate;
    const raw = await (this.source as () => string | number | Promise<string | number>)();
    const rate = this.checkRate(raw);
    this.cached = { rate, at: this.now() };
    return rate;
  }

  /** A user amount in the unit -> whole sats (rounded down) and the `display` record for the call. */
  async toSats(amount: string | number): Promise<{ amountSats: string; display: DisplayAmount }> {
    const rate = await this.rate();
    const a = parseDecimal(amount, 'amount');
    const r = parseDecimal(rate, 'rate');
    const sats = (a.n * r.n) / 10n ** BigInt(a.scale + r.scale);
    return { amountSats: sats.toString(), display: { unit: this.code, amount: formatDecimal(a.n, a.scale, AMOUNT_SCALE), satsPerUnit: rate } };
  }

  /** Sats -> the unit, rounded down to the unit's decimals. */
  async fromSats(sats: string | number | bigint): Promise<string> {
    const rate = await this.rate();
    const s = BigInt(typeof sats === 'number' ? Math.trunc(sats) : sats);
    const r = parseDecimal(rate, 'rate');
    // s / (r.n / 10^r.scale) at `decimals` places = s * 10^(r.scale + decimals) / r.n
    const scaled = (s * 10n ** BigInt(r.scale + this.decimals)) / r.n;
    return formatDecimal(scaled, this.decimals, this.decimals);
  }

  private checkRate(v: string | number): string {
    const r = parseDecimal(v, 'satsPerUnit');
    if (r.n === 0n) throw new Error('satsPerUnit must be positive');
    return formatDecimal(r.n, r.scale, RATE_SCALE);
  }
}
