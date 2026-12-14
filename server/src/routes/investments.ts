import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { accounts, tickerPrices, trades, transactions } from '../db/schema.js';
import { accountHoldings, isInvestmentType } from '../services/holdingsService.js';
import { getBudgetSettings, updateBudgetSettings } from '../services/mainAmountService.js';
import { currencySchema, isoDate } from '../utils/validation.js';

type RefreshHandler = (symbol?: string) => Promise<{ updated: number }>;
type SearchHandler = (query: string) => Promise<Array<{ symbol: string; name: string; assetType: string }>>;
type LatestPriceHandler = (
  symbol: string,
) => Promise<{ price: number; date: string; currency: string; source: 'api' } | null>;
let refreshHandler: RefreshHandler | null = null;
let searchHandler: SearchHandler | null = null;
let latestPriceHandler: LatestPriceHandler | null = null;

/** Registered by the Node server (`index.ts`) so demo builds don't bundle network/undici code. */
export function registerPriceRefresher(fn: RefreshHandler) {
  refreshHandler = fn;
}

export function registerTickerSearcher(fn: SearchHandler) {
  searchHandler = fn;
}

export function registerLatestPriceFetcher(fn: LatestPriceHandler) {
  latestPriceHandler = fn;
}

export const investmentsRouter = Router();

const symbolSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .transform((s) => s.toUpperCase())
  .refine((s) => /^[A-Z0-9.-]+$/.test(s), 'Symbol may contain letters, numbers, dots, or hyphens');

const manualPriceSchema = z.object({
  symbol: symbolSchema,
  date: isoDate,
  price: z.number().int().positive().max(1e13),
  currency: currencySchema.optional(),
});

const settingsSchema = z.object({
  enabled: z.boolean().optional(),
  url: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .refine((u) => !u || /^https:\/\//i.test(u), 'Price server URL must start with https://'),
});

// GET /api/investments/accounts/:id/holdings — positions & valuation for an investment account
investmentsRouter.get('/accounts/:id/holdings', (req, res) => {
  const account = db.select().from(accounts).where(eq(accounts.id, req.params.id)).get();
  if (!account) return res.status(404).json({ error: 'Account not found' });
  if (!isInvestmentType(account.type)) {
    return res.status(400).json({ error: 'Not an investment account' });
  }
  const asOf = typeof req.query.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf)
    ? req.query.asOf
    : undefined;
  res.json(accountHoldings(account.id, asOf));
});

// GET /api/investments/prices/status — EOD price download settings and last sync state
investmentsRouter.get('/prices/status', (_req, res) => {
  const s = getBudgetSettings();
  res.json({
    enabled: s.pricesEnabled === 1,
    url: s.pricesUrl,
    lastFetchedAt: s.pricesLastFetchedAt,
    lastError: s.pricesLastError,
  });
});

// PUT /api/investments/prices/settings — enable/disable EOD price downloads or set custom URL
investmentsRouter.put('/prices/settings', (req, res) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const patch: Parameters<typeof updateBudgetSettings>[0] = {};
  if (parsed.data.enabled !== undefined) patch.pricesEnabled = parsed.data.enabled ? 1 : 0;
  if (parsed.data.url !== undefined) patch.pricesUrl = parsed.data.url || null;
  const updated = updateBudgetSettings(patch);
  res.json({
    enabled: updated.pricesEnabled === 1,
    url: updated.pricesUrl,
    lastFetchedAt: updated.pricesLastFetchedAt,
    lastError: updated.pricesLastError,
  });
});

// POST /api/investments/prices/refresh — fetch latest EOD prices from external API
investmentsRouter.post('/prices/refresh', async (req, res) => {
  if (!refreshHandler) {
    return res.status(403).json({ error: 'Price downloads are not available in this mode' });
  }
  const symbol =
    typeof req.body?.symbol === 'string' && req.body.symbol.trim()
      ? req.body.symbol.trim().toUpperCase()
      : undefined;
  try {
    const result = await refreshHandler(symbol);
    res.json(result);
  } catch (err) {
    const message =
      err instanceof Error && err.name === 'PriceFetchError'
        ? err.message
        : 'Failed to refresh prices';
    res.status(422).json({ error: message });
  }
});

// POST /api/investments/prices — manually record or override an EOD price
investmentsRouter.post('/prices', (req, res) => {
  const parsed = manualPriceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { symbol, date, price } = parsed.data;
  const currency = parsed.data.currency ?? getBudgetSettings().currency ?? 'USD';
  const id = `manual:${date}:${symbol}`;
  db.insert(tickerPrices)
    .values({ id, symbol, date, price, currency, source: 'manual' })
    .onConflictDoUpdate({
      target: tickerPrices.id,
      set: { price, currency },
    })
    .run();
  res.status(201).json({ id, symbol, date, price, currency, source: 'manual' });
});

// GET /api/investments/tickers/search?q=... — fast opt-in ticker lookup (returns [] when disabled/demo)
investmentsRouter.get('/tickers/search', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q || !searchHandler) return res.json([]);
  const results = await searchHandler(q);
  res.json(results);
});

// GET /api/investments/prices/:symbol/latest — most recent price from DB (or API if enabled)
investmentsRouter.get('/prices/:symbol/latest', async (req, res) => {
  const symbol = req.params.symbol.trim().toUpperCase();
  if (!symbol) return res.json(null);

  const dbPrice = db
    .select()
    .from(tickerPrices)
    .where(eq(tickerPrices.symbol, symbol))
    .orderBy(desc(tickerPrices.date))
    .limit(1)
    .get();
  if (dbPrice) {
    return res.json({
      symbol,
      price: dbPrice.price,
      date: dbPrice.date,
      source: dbPrice.source,
    });
  }

  const lastTrade = db
    .select({ price: trades.price, date: transactions.date })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .where(eq(trades.symbol, symbol))
    .orderBy(desc(transactions.date))
    .limit(1)
    .get();
  if (lastTrade) {
    return res.json({
      symbol,
      price: lastTrade.price,
      date: lastTrade.date,
      source: 'trade',
    });
  }

  if (latestPriceHandler) {
    const fetched = await latestPriceHandler(symbol);
    if (fetched) {
      return res.json({ symbol, ...fetched });
    }
  }
  res.json(null);
});

// GET /api/investments/prices/:symbol — price history for a symbol
investmentsRouter.get('/prices/:symbol', (req, res) => {
  const symbol = req.params.symbol.trim().toUpperCase();
  const rows = db
    .select()
    .from(tickerPrices)
    .where(eq(tickerPrices.symbol, symbol))
    .orderBy(desc(tickerPrices.date))
    .limit(365)
    .all();
  res.json(rows);
});
