import { describe, expect, it } from 'vitest';
import { pricesFromChartResponse } from './tickerPriceFetchService.js';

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
});
