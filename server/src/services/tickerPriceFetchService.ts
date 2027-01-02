// Downloading daily end-of-day ticker prices when the user opts in (Settings → Investments).
// Mirrors rateFetchService.ts: uses safeFetch (HTTPS + public IPs only), 30s timeout, and
// stores EOD prices locally in `ticker_prices`. Node-only: the browser demo never downloads prices.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { fetch, type Response } from 'undici';
import { db } from '../db/index.js';
import { tickerPrices, trades, transactions } from '../db/schema.js';
import { minorUnits } from '../utils/currencies.js';
import { decimalToMinor } from '../utils/money.js';
import { getBudgetSettings, todayIso, updateBudgetSettings } from './mainAmountService.js';
import { readTextLimited, safeFetch } from './safeFetch.js';

/** Default public EOD chart endpoint (Yahoo Finance v8 chart JSON) */
export const DEFAULT_PRICES_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';

const TIMEOUT_MS = 30_000;
const SEARCH_TIMEOUT_MS = 3_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Auto-refresh at most once every 12 hours */
export const PRICES_REFRESH_MS = 12 * 60 * 60 * 1000;

export type TradeAssetType = 'Stock' | 'ETF' | 'Mutual Fund' | 'Crypto';

export interface TickerSearchResult {
  symbol: string;
  name: string;
  assetType: TradeAssetType;
}

const yahooSearchSchema = z.object({
  quotes: z
    .array(
      z.object({
        symbol: z.string(),
        shortname: z.string().optional(),
        longname: z.string().optional(),
        quoteType: z.string().optional(),
      }),
    )
    .optional(),
});

export function mapQuoteTypeToAssetType(quoteType?: string): TradeAssetType | null {
  switch ((quoteType ?? '').toUpperCase()) {
    case 'EQUITY':
      return 'Stock';
    case 'ETF':
      return 'ETF';
    case 'MUTUALFUND':
      return 'Mutual Fund';
    case 'CRYPTOCURRENCY':
      return 'Crypto';
    default:
      return null;
  }
}

export class PriceFetchError extends Error {
  override name = 'PriceFetchError';
}

const yahooChartSchema = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.object({
            currency: z.string().optional(),
          }),
          timestamp: z.array(z.number()).optional(),
          indicators: z.object({
            quote: z
              .array(
                z.object({
                  close: z.array(z.number().nullable()).optional(),
                }),
              )
              .optional(),
          }),
        }),
      )
      .nullable(),
  }),
});

const SUBUNIT_CURRENCY: Record<string, { currency: string; divisor: number }> = {
  GBp: { currency: 'GBP', divisor: 100 },
  GBX: { currency: 'GBP', divisor: 100 },
  ILA: { currency: 'ILS', divisor: 100 },
  ILX: { currency: 'ILS', divisor: 100 },
  ZAc: { currency: 'ZAR', divisor: 100 },
  ZAX: { currency: 'ZAR', divisor: 100 },
};

/** Parse a Yahoo-style chart JSON response into `ticker_prices` rows. Pure for unit testing. */
export function pricesFromChartResponse(
  symbol: string,
  body: unknown,
): Array<typeof tickerPrices.$inferInsert> {
  const parsed = yahooChartSchema.safeParse(body);
  const result = parsed.success ? parsed.data.chart.result?.[0] : null;
  if (!result) {
    throw new PriceFetchError(`The price server sent something unexpected for ${symbol}`);
  }
  const rawCurrency = result.meta.currency ?? 'USD';
  const subunit = SUBUNIT_CURRENCY[rawCurrency];
  const currency = (subunit ? subunit.currency : rawCurrency).toUpperCase();
  const divisor = subunit?.divisor ?? 1;
  const minor = minorUnits(currency);
  const timestamps = result.timestamp ?? [];
  const closes = result.indicators.quote?.[0]?.close ?? [];
  const rows: Array<typeof tickerPrices.$inferInsert> = [];
  const seenDates = new Set<string>();

  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const close = closes[i];
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
    if (typeof close !== 'number' || !Number.isFinite(close) || close <= 0) continue;
    const d = new Date(ts * 1000);
    if (Number.isNaN(d.getTime())) continue;
    const date = d.toISOString().slice(0, 10);
    if (seenDates.has(date)) continue;
    seenDates.add(date);
    const adjusted = divisor === 1 ? close : close / divisor;
    const decimalText = String(adjusted).includes('e') ? adjusted.toFixed(12) : String(adjusted);
    const price = decimalToMinor(decimalText, minor);
    if (price === null || price <= 0) continue;
    rows.push({
      id: `api:${date}:${symbol}`,
      symbol,
      date,
      price,
      currency,
      source: 'api',
    });
  }
  return rows;
}

function source(): { url: string; trusted: boolean } {
  const chosen = getBudgetSettings().pricesUrl;
  if (chosen) return { url: chosen, trusted: false };
  const operator = process.env.FLYBUDGET_TICKER_PRICES_URL;
  if (operator) return { url: operator, trusted: true };
  return { url: DEFAULT_PRICES_URL, trusted: false };
}

async function getJson(url: string, trusted: boolean): Promise<unknown> {
  let response: Response;
  try {
    response = trusted
      ? await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      : await safeFetch(url, {}, { timeoutMs: TIMEOUT_MS });
  } catch {
    throw new PriceFetchError("Couldn't reach the ticker price server");
  }
  if (!response.ok) {
    throw new PriceFetchError(`The ticker price server answered ${response.status}`);
  }
  try {
    return JSON.parse(await readTextLimited(response, MAX_RESPONSE_BYTES));
  } catch {
    throw new PriceFetchError('The ticker price server sent something unexpected');
  }
}

function tradedSymbolsWithRange(): Array<{ symbol: string; earliestDate: string }> {
  return db
    .select({
      symbol: trades.symbol,
      earliestDate: sql<string>`min(${transactions.date})`,
    })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .groupBy(trades.symbol)
    .all();
}

function upsertPrices(rows: Array<typeof tickerPrices.$inferInsert>) {
  if (!rows.length) return;
  db.transaction((tx) => {
    for (const row of rows) {
      tx.insert(tickerPrices)
        .values(row)
        .onConflictDoUpdate({
          target: tickerPrices.id,
          set: { price: row.price, currency: row.currency },
        })
        .run();
    }
  });
}

/** Fetch EOD prices for all traded symbols (or a single symbol). */
export async function refreshTickerPrices(onlySymbol?: string): Promise<{ updated: number }> {
  const { url, trusted } = source();
  const base = url.replace(/\/+$/, '');
  const symbols = tradedSymbolsWithRange().filter((s) => !onlySymbol || s.symbol === onlySymbol);
  if (!symbols.length) {
    if (!onlySymbol) {
      updateBudgetSettings({
        pricesLastFetchedAt: new Date().toISOString(),
        pricesLastError: null,
      });
    }
    return { updated: 0 };
  }

  let updated = 0;
  let lastError: unknown = null;
  let succeeded = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    for (const { symbol, earliestDate } of symbols) {
      try {
        const range = db
          .select({
            minD: sql<string | null>`min(${tickerPrices.date})`,
            maxD: sql<string | null>`max(${tickerPrices.date})`,
          })
          .from(tickerPrices)
          .where(and(eq(tickerPrices.symbol, symbol), eq(tickerPrices.source, 'api')))
          .get();

        const rawFromDate =
          !range?.minD || range.minD > earliestDate ? earliestDate : (range.maxD ?? earliestDate);
        const today = todayIso();
        const fromDate = rawFromDate > today ? today : rawFromDate;
        const fromMs = Date.parse(`${fromDate}T00:00:00Z`);
        // Subtract 5 days overlap so corrections/recent closes are always picked up
        const period1 = Math.max(0, Math.floor(fromMs / 1000) - 5 * 86400);
        const requestUrl = `${base}/${encodeURIComponent(symbol)}?interval=1d&period1=${period1}&period2=${nowSec}`;
        const body = await getJson(requestUrl, trusted);
        const rows = pricesFromChartResponse(symbol, body);
        upsertPrices(rows);
        updated += rows.length;
        succeeded++;
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError && succeeded === 0) {
      throw lastError;
    }
    const lastMessage = lastError
      ? lastError instanceof PriceFetchError
        ? lastError.message
        : "Couldn't refresh ticker prices"
      : null;
    if (!onlySymbol) {
      updateBudgetSettings({
        pricesLastFetchedAt: new Date().toISOString(),
        pricesLastError: lastMessage,
      });
    } else {
      updateBudgetSettings({ pricesLastError: lastMessage });
    }
    return { updated };
  } catch (err) {
    const message = err instanceof PriceFetchError ? err.message : "Couldn't refresh ticker prices";
    updateBudgetSettings({ pricesLastError: message });
    throw err;
  }
}

let inFlight: Promise<unknown> | null = null;

/** Fast, opt-in ticker search (only runs when pricesEnabled is on; times out after 3s). */
export async function searchTickers(query: string): Promise<TickerSearchResult[]> {
  const q = query.trim();
  if (!q || !getBudgetSettings().pricesEnabled) return [];
  const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`;
  try {
    const response = await safeFetch(searchUrl, {}, { timeoutMs: SEARCH_TIMEOUT_MS });
    if (!response.ok) return [];
    const json = JSON.parse(await readTextLimited(response, 512 * 1024));
    const parsed = yahooSearchSchema.safeParse(json);
    if (!parsed.success || !parsed.data.quotes) return [];
    const results: TickerSearchResult[] = [];
    for (const item of parsed.data.quotes) {
      const assetType = mapQuoteTypeToAssetType(item.quoteType);
      if (!assetType) continue;
      results.push({
        symbol: item.symbol.toUpperCase(),
        name: item.shortname ?? item.longname ?? item.symbol,
        assetType,
      });
    }
    return results;
  } catch {
    return [];
  }
}

/** Fetch the most recent EOD/quote price for a single symbol when `pricesEnabled` is on. */
export async function fetchLatestTickerPrice(
  symbol: string,
): Promise<{ price: number; date: string; currency: string; source: 'api' } | null> {
  if (!getBudgetSettings().pricesEnabled) return null;
  const { url, trusted } = source();
  const base = url.replace(/\/+$/, '');
  const nowSec = Math.floor(Date.now() / 1000);
  const period1 = nowSec - 7 * 86400;
  try {
    const body = await getJson(
      `${base}/${encodeURIComponent(symbol)}?interval=1d&period1=${period1}&period2=${nowSec}`,
      trusted,
    );
    const rows = pricesFromChartResponse(symbol, body);
    if (!rows.length) return null;
    upsertPrices(rows);
    const latest = rows[rows.length - 1];
    return {
      price: latest.price,
      date: latest.date,
      currency: latest.currency,
      source: 'api',
    };
  } catch {
    return null;
  }
}

/** Refresh prices in the background if enabled and stale. */
export async function ensureFreshTickerPrices(): Promise<void> {
  const s = getBudgetSettings();
  if (!s.pricesEnabled) return;
  const last = s.pricesLastFetchedAt ? Date.parse(s.pricesLastFetchedAt) : 0;
  if (last && Date.now() - last < PRICES_REFRESH_MS) return;
  if (inFlight) {
    await inFlight;
    return;
  }
  inFlight = refreshTickerPrices().catch(() => {});
  try {
    await inFlight;
  } finally {
    inFlight = null;
  }
}
