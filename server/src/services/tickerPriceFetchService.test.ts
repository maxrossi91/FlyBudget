import { describe, expect, it } from 'vitest';
import { mapQuoteTypeToAssetType, pricesFromChartResponse } from './tickerPriceFetchService.js';

describe('pricesFromChartResponse', () => {
  it('parses valid Yahoo-style chart JSON into EOD ticker_prices rows', () => {
    const body = {
      chart: {
        result: [
          {
            meta: { currency: 'USD' },
            timestamp: [1733356800, 1733443200],
            indicators: {
              quote: [{ close: [242.65, 243.04] }],
            },
          },
        ],
      },
    };
    const rows = pricesFromChartResponse('AAPL', body);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      symbol: 'AAPL',
      price: 24265,
      currency: 'USD',
      source: 'api',
    });
    expect(rows[1].price).toBe(24304);
  });

  it('skips null or non-positive closes and throws on malformed response', () => {
    const body = {
      chart: {
        result: [
          {
            meta: { currency: 'JPY' },
            timestamp: [1733356800, 1733443200],
            indicators: { quote: [{ close: [null, 1500] }] },
          },
        ],
      },
    };
    const rows = pricesFromChartResponse('7203.T', body);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ symbol: '7203.T', price: 1500, currency: 'JPY' });

    expect(() => pricesFromChartResponse('AAPL', { chart: { result: null } })).toThrow();
  });

  it('maps Yahoo quoteType to Stock / ETF / Mutual Fund / Crypto', () => {
    expect(mapQuoteTypeToAssetType('EQUITY')).toBe('Stock');
    expect(mapQuoteTypeToAssetType('ETF')).toBe('ETF');
    expect(mapQuoteTypeToAssetType('MUTUALFUND')).toBe('Mutual Fund');
    expect(mapQuoteTypeToAssetType('CRYPTOCURRENCY')).toBe('Crypto');
    expect(mapQuoteTypeToAssetType('INDEX')).toBeNull();
  });

  it('skips out-of-range timestamps without throwing RangeError', () => {
    const body = {
      chart: {
        result: [
          {
            meta: { currency: 'USD' },
            timestamp: [1e15, 1733356800],
            indicators: { quote: [{ close: [100, 242.65] }] },
          },
        ],
      },
    };
    const rows = pricesFromChartResponse('AAPL', body);
    expect(rows).toHaveLength(1);
    expect(rows[0].price).toBe(24265);
  });
});
