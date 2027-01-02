import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  formatQuantityScaled,
  normalizeQuantity,
  parseQuantityScaled,
  tradeCashValue,
} from './decimal.js';

describe('decimal share math', () => {
  it('round-trips integer and 8-decimal quantities', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 99_999_999 }),
        (whole, frac) => {
          if (whole === 0 && frac === 0) return;
          const raw = `${whole}.${String(frac).padStart(8, '0')}`;
          const scaled = parseQuantityScaled(raw);
          expect(scaled).toBe(BigInt(whole) * 100_000_000n + BigInt(frac));
          const normalized = normalizeQuantity(raw);
          expect(normalized).toBe(formatQuantityScaled(scaled!));
        },
      ),
    );
  });

  it('rejects negative, zero-normalized, or malformed quantities', () => {
    expect(normalizeQuantity('0')).toBeNull();
    expect(normalizeQuantity('-5')).toBeNull();
    expect(normalizeQuantity('abc')).toBeNull();
    expect(normalizeQuantity('1.123456789')).toBeNull();
    expect(normalizeQuantity('010.5000')).toBe('10.5');
  });

  it('computes exact minor units without float drift', () => {
    expect(tradeCashValue('0.1', 1000)).toBe(100);
    expect(tradeCashValue('2.5', 15000)).toBe(37500);
    expect(tradeCashValue('0.00125', 8000000)).toBe(10000);
  });
});
