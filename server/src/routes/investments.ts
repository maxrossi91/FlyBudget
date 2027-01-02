import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { db } from '../db/index.js';
import { accounts, tickerPrices, trades, transactions } from '../db/schema.js';
import {
  accountHoldings,
  convertPriceToCurrency,
  heldSharesForSymbol,
  isInvestmentType,
  validateAccountSymbolPositions,
} from '../services/holdingsService.js';
import {
  currencyContext,
  getBudgetSettings,
  updateBudgetSettings,
} from '../services/mainAmountService.js';
import { formatQuantityScaled, normalizeQuantity, parseQuantityScaled } from '../utils/decimal.js';
import { symbolSchema, tradeSchema } from '../utils/tradeValidation.js';
import { currencySchema, isoDate } from '../utils/validation.js';

type RefreshHandler = (symbol?: string) => Promise<{ updated: number }>;
type SearchHandler = (
  query: string,
) => Promise<Array<{ symbol: string; name: string; assetType: string }>>;
type LatestPriceHandler = (
  symbol: string,
) => Promise<{ price: number; date: string; currency: string; source: 'api' } | null>;
type UrlChecker = (url: string) => void;
let refreshHandler: RefreshHandler | null = null;
let searchHandler: SearchHandler | null = null;
let latestPriceHandler: LatestPriceHandler | null = null;
let priceUrlChecker: UrlChecker | null = null;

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

export function registerPriceUrlChecker(fn: UrlChecker) {
  priceUrlChecker = fn;
}

export const investmentsRouter = Router();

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

const refreshBodySchema = z
  .object({
    symbol: symbolSchema.optional(),
  })
  .optional();

// GET /api/investments/accounts/:id/holdings — positions & valuation for an investment account
investmentsRouter.get('/accounts/:id/holdings', (req, res) => {
  const account = db.select().from(accounts).where(eq(accounts.id, req.params.id)).get();
  if (!account) return res.status(404).json({ error: 'Account not found' });
  if (!isInvestmentType(account.type)) {
    return res.status(400).json({ error: 'Not an investment account' });
  }
  let asOf: string | undefined;
  if (req.query.asOf !== undefined) {
    const parsedAsOf = isoDate.safeParse(req.query.asOf);
    if (!parsedAsOf.success) return res.status(400).json({ error: 'Invalid asOf date' });
    asOf = parsedAsOf.data;
  }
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
investmentsRouter.put('/prices/settings', (req, res, next) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const nextUrl = parsed.data.url !== undefined ? parsed.data.url || null : undefined;
  if (nextUrl && priceUrlChecker) {
    try {
      priceUrlChecker(nextUrl);
    } catch (err) {
      if (err instanceof Error && err.name === 'UnsafeUrlError') {
        return res.status(400).json({ error: err.message });
      }
      return next(err);
    }
  }
  const prev = getBudgetSettings();
  const patch: Parameters<typeof updateBudgetSettings>[0] = {};
  if (parsed.data.enabled !== undefined) {
    patch.pricesEnabled = parsed.data.enabled ? 1 : 0;
    if (!parsed.data.enabled) patch.pricesLastError = null;
  }
  if (nextUrl !== undefined) {
    patch.pricesUrl = nextUrl;
    if (nextUrl !== (prev.pricesUrl ?? null)) {
      patch.pricesLastFetchedAt = null;
      patch.pricesLastError = null;
    }
  }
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
  const parsedBody = refreshBodySchema.safeParse(req.body);
  if (!parsedBody.success) {
    return res.status(400).json({ error: parsedBody.error.flatten() });
  }
  if (!refreshHandler) {
    return res.status(403).json({ error: 'Price downloads are not available in this mode' });
  }
  const symbol = parsedBody.data?.symbol;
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

const SOURCE_PRIORITY: Record<string, number> = { manual: 3, api: 2, trade: 1 };

// GET /api/investments/prices/:symbol/latest — most recent price from DB (or API if enabled)
investmentsRouter.get('/prices/:symbol/latest', async (req, res) => {
  const parsedSymbol = symbolSchema.safeParse(req.params.symbol);
  if (!parsedSymbol.success) return res.status(400).json({ error: 'Invalid ticker symbol' });
  const symbol = parsedSymbol.data;

  const ctx = currencyContext();
  const queryCurrency =
    typeof req.query.currency === 'string' && currencySchema.safeParse(req.query.currency).success
      ? req.query.currency.toUpperCase()
      : null;
  const queryAccountId =
    typeof req.query.accountId === 'string' && req.query.accountId.trim()
      ? req.query.accountId.trim()
      : null;
  const targetCurrency =
    queryCurrency ?? (queryAccountId ? (ctx.currencies.get(queryAccountId) ?? ctx.budget) : null);

  const respondConverted = (
    price: number,
    sourceCurrency: string | null | undefined,
    date: string,
    source: string,
  ): boolean => {
    if (!targetCurrency) {
      res.json({ symbol, price, date, source, currency: sourceCurrency ?? undefined });
      return true;
    }
    const converted = convertPriceToCurrency(price, sourceCurrency, targetCurrency, date, ctx);
    if (converted === null) return false;
    res.json({ symbol, price: converted, date, source, currency: targetCurrency });
    return true;
  };

  const dbRows = db
    .select()
    .from(tickerPrices)
    .where(eq(tickerPrices.symbol, symbol))
    .orderBy(desc(tickerPrices.date))
    .limit(5)
    .all();
  if (dbRows.length) {
    const latestDate = dbRows[0].date;
    const dbPrice = dbRows
      .filter((r) => r.date === latestDate)
      .sort((a, b) => (SOURCE_PRIORITY[b.source] ?? 0) - (SOURCE_PRIORITY[a.source] ?? 0))[0];
    if (respondConverted(dbPrice.price, dbPrice.currency, dbPrice.date, dbPrice.source)) return;
  }

  const lastTrade = db
    .select({
      price: trades.price,
      date: transactions.date,
      accountCurrency: accounts.currency,
    })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(eq(trades.symbol, symbol))
    .orderBy(desc(transactions.date), desc(transactions.createdAt), desc(transactions.id))
    .limit(1)
    .get();
  if (lastTrade) {
    if (
      respondConverted(
        lastTrade.price,
        lastTrade.accountCurrency ?? ctx.budget,
        lastTrade.date,
        'trade',
      )
    ) {
      return;
    }
  }

  if (latestPriceHandler) {
    const fetched = await latestPriceHandler(symbol);
    if (fetched) {
      if (respondConverted(fetched.price, fetched.currency, fetched.date, fetched.source)) return;
    }
  }
  res.json(null);
});

// PUT /api/investments/transactions/:id/trade — attach or update a trade on an existing transaction
investmentsRouter.put('/transactions/:id/trade', (req, res) => {
  const parsed = tradeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const existing = db.select().from(transactions).where(eq(transactions.id, req.params.id)).get();
  if (!existing) return res.status(404).json({ error: 'Transaction not found' });
  if (existing.reconciled === 1) {
    return res.status(403).json({ error: 'Cannot modify a reconciled transaction' });
  }
  if (existing.isParent === 1 || existing.parentTransactionId) {
    return res.status(400).json({ error: 'Split transactions cannot be linked to a trade' });
  }
  if (existing.transferTransactionId) {
    return res.status(400).json({ error: 'Transfers cannot be linked to a trade' });
  }
  if (existing.isAdjustment === 1) {
    return res.status(400).json({ error: 'Balance adjustments cannot be linked to a trade' });
  }

  const account = db.select().from(accounts).where(eq(accounts.id, existing.accountId)).get();
  if (!account || !isInvestmentType(account.type)) {
    return res.status(400).json({ error: 'Trades are only allowed in investment accounts' });
  }

  const { tradeType, symbol, assetType, quantity, price, fee } = parsed.data;
  if (tradeType === 'buy' && existing.amount > 0) {
    return res.status(400).json({ error: 'Buy trades must have a negative or zero cash impact' });
  }
  if (tradeType === 'sell' && existing.amount < 0) {
    return res.status(400).json({ error: 'Sell trades must have a positive or zero cash impact' });
  }

  const normalizedQty = normalizeQuantity(quantity)!;
  const qtyScaled = parseQuantityScaled(normalizedQty)!;
  const existingTrade = db.select().from(trades).where(eq(trades.transactionId, existing.id)).get();

  if (tradeType === 'sell') {
    let held = heldSharesForSymbol(existing.accountId, symbol, existing.date);
    if (existingTrade?.tradeType === 'sell' && existingTrade.symbol === symbol) {
      held += parseQuantityScaled(existingTrade.quantity) ?? 0n;
    }
    if (qtyScaled > held) {
      return res.status(400).json({
        error: `Cannot sell ${normalizedQty} shares of ${symbol}: only ${formatQuantityScaled(held)} held`,
      });
    }
  }
  if (existingTrade && existingTrade.symbol !== symbol && existingTrade.tradeType === 'buy') {
    const oldSymErr = validateAccountSymbolPositions(existing.accountId, existingTrade.symbol, {
      excludeTxId: existing.id,
    });
    if (oldSymErr) return res.status(400).json({ error: oldSymErr });
  }
  const posErr = validateAccountSymbolPositions(existing.accountId, symbol, {
    overrideTx: {
      transactionId: existing.id,
      date: existing.date,
      createdAt: existing.createdAt,
      tradeType,
      quantity: normalizedQty,
    },
  });
  if (posErr) return res.status(400).json({ error: posErr });

  const saved = db.transaction((tx) => {
    if (existing.categoryId !== null) {
      tx.update(transactions)
        .set({ categoryId: null })
        .where(eq(transactions.id, existing.id))
        .run();
    }
    if (existingTrade) {
      tx.update(trades)
        .set({
          tradeType,
          symbol,
          assetType: assetType ?? null,
          quantity: normalizedQty,
          price,
          fee,
        })
        .where(eq(trades.id, existingTrade.id))
        .run();
      return tx.select().from(trades).where(eq(trades.id, existingTrade.id)).get()!;
    }
    const row = {
      id: nanoid(),
      transactionId: existing.id,
      tradeType,
      symbol,
      assetType: assetType ?? null,
      quantity: normalizedQty,
      price,
      fee,
    };
    tx.insert(trades).values(row).run();
    return tx.select().from(trades).where(eq(trades.id, row.id)).get()!;
  });

  res.json(saved);
});

// DELETE /api/investments/transactions/:id/trade — unlink a trade from an existing transaction
investmentsRouter.delete('/transactions/:id/trade', (req, res) => {
  const existing = db.select().from(transactions).where(eq(transactions.id, req.params.id)).get();
  if (!existing) return res.status(404).json({ error: 'Transaction not found' });
  if (existing.reconciled === 1) {
    return res.status(403).json({ error: 'Cannot modify a reconciled transaction' });
  }
  const existingTrade = db.select().from(trades).where(eq(trades.transactionId, existing.id)).get();
  if (!existingTrade) return res.status(404).json({ error: 'Trade not found' });
  if (existingTrade.tradeType === 'buy') {
    const posErr = validateAccountSymbolPositions(existing.accountId, existingTrade.symbol, {
      excludeTxId: existing.id,
    });
    if (posErr) return res.status(400).json({ error: posErr });
  }
  db.delete(trades).where(eq(trades.id, existingTrade.id)).run();
  res.json({ ok: true });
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
