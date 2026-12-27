/**
 * Exact decimal arithmetic for stock/crypto share quantities (up to 8 decimal places).
 * Uses BigInt scaled by 10^8 so summing fractional shares never suffers IEEE-754 drift.
 */

export const QUANTITY_DECIMALS = 8;
export const QUANTITY_SCALE = 100_000_000n;

const POSITIVE_DECIMAL_RE = /^(\d{1,12})(?:\.(\d{1,8}))?$/;

/** Parse a non-negative decimal string (up to 8 decimals) into scaled BigInt, or null if invalid. */
export function parseQuantityScaled(raw: string): bigint | null {
  const s = raw.trim();
  if (!s) return null;
  const m = POSITIVE_DECIMAL_RE.exec(s);
  if (!m) return null;
  const whole = BigInt(m[1]);
  const frac = (m[2] ?? '').padEnd(QUANTITY_DECIMALS, '0');
  return whole * QUANTITY_SCALE + BigInt(frac);
}

/** Normalize a positive decimal string (strips leading/trailing redundant zeros, e.g. "010.500" -> "10.5"). */
export function normalizeQuantity(raw: string): string | null {
  const scaled = parseQuantityScaled(raw);
  if (scaled === null || scaled <= 0n) return null;
  return formatQuantityScaled(scaled);
}

/** Format a scaled BigInt quantity as a clean decimal string. */
export function formatQuantityScaled(scaled: bigint): string {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  const whole = abs / QUANTITY_SCALE;
  const frac = (abs % QUANTITY_SCALE)
    .toString()
    .padStart(QUANTITY_DECIMALS, '0')
    .replace(/0+$/, '');
  const text = frac ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${text}` : text;
}

/** Integer division rounded halves away from zero (d > 0). */
export function divRoundBigInt(n: bigint, d: bigint): bigint {
  const q = n / d;
  const r = n % d;
  if (2n * (r < 0n ? -r : r) >= d) return n < 0n ? q - 1n : q + 1n;
  return q;
}

/**
 * Exact cash value in minor units for `scaledQty * priceMinorUnits`,
 * rounded to nearest integer minor unit (halves away from zero).
 */
export function multiplyScaledByMinorUnits(scaledQty: bigint, priceMinorUnits: number): number {
  const result = Number(divRoundBigInt(scaledQty * BigInt(priceMinorUnits), QUANTITY_SCALE));
  if (!Number.isSafeInteger(result)) throw new RangeError('Trade total is out of range');
  return result;
}

/** Convenience: `parseQuantityScaled(qtyStr) * priceMinorUnits` rounded to integer minor units. */
export function tradeCashValue(qtyStr: string, priceMinorUnits: number): number | null {
  const scaled = parseQuantityScaled(qtyStr);
  if (scaled === null) return null;
  return multiplyScaledByMinorUnits(scaled, priceMinorUnits);
}
