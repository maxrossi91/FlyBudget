import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { computeTradePreview, parseTradeQty } from './tradeMath';

describe('tradeMath (property-based)', () => {
  it('computes non-positive cash for buys and gross - fee for sells', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        (qtyInt, price, fee) => {
          const buy = computeTradePreview({
            tradeType: 'buy',
            quantity: String(qtyInt),
            price,
            fee,
            heldShares: 0,
          });
          expect(buy.oversold).toBe(false);
          expect(buy.totalCash).toBe(-(qtyInt * price + fee));
          expect(buy.totalCash).toBeLessThanOrEqual(0);

          const sell = computeTradePreview({
            tradeType: 'sell',
            quantity: String(qtyInt),
            price,
            fee,
            heldShares: qtyInt,
          });
          expect(sell.oversold).toBe(false);
          expect(sell.totalCash).toBe(qtyInt * price - fee);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('adds back existingSoldSameSymbol when editing a sell and flags overselling', () => {
    const editingSame = computeTradePreview({
      tradeType: 'sell',
      quantity: '5',
      price: 10_000,
      fee: 0,
      heldShares: 2,
      existingSoldSameSymbol: 3,
    });
    expect(editingSame.heldNum).toBe(5);
    expect(editingSame.oversold).toBe(false);

    const oversold = computeTradePreview({
      tradeType: 'sell',
      quantity: '6',
      price: 10_000,
      fee: 0,
      heldShares: 2,
      existingSoldSameSymbol: 3,
    });
    expect(oversold.heldNum).toBe(5);
    expect(oversold.oversold).toBe(true);
  });

  it('rejects malformed or >8-decimal quantities', () => {
    expect(parseTradeQty('10.12345678')).toBe(10.12345678);
    expect(parseTradeQty('10.123456789')).toBe(0);
    expect(parseTradeQty('-5')).toBe(0);
    expect(parseTradeQty('abc')).toBe(0);
  });
});
