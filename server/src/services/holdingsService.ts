import { and, asc, desc, eq, inArray, lte } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, tickerPrices, trades, transactions } from '../db/schema.js';
import { currencyContext, todayIso, type CurrencyContext } from './mainAmountService.js';
import { minorUnits } from '../utils/currencies.js';
import { convertMinor } from '../utils/money.js';
import {
  divRoundBigInt,
  formatQuantityScaled,
  multiplyScaledByMinorUnits,
  parseQuantityScaled,
  QUANTITY_SCALE,
} from '../utils/decimal.js';

export const INVESTMENT_TYPES = new Set<string>(['investment', 'retirement', 'crypto']);

export function isInvestmentType(type: string): boolean {
  return INVESTMENT_TYPES.has(type);
}

export interface Holding {
  symbol: string;
  shares: string;
  /** Average cost per 1 share in account currency minor units */
  avgCost: number;
  /** Total cost basis in account currency minor units */
  totalCost: number;
  /** Latest known price per 1 share in account currency minor units */
  latestPrice: number;
  priceDate: string;
  priceSource: 'api' | 'manual' | 'trade';
  /** Market value = shares * latestPrice, in account currency minor units */
  marketValue: number;
  unrealizedGain: number;
  unrealizedGainPct: number | null;
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const toSafeNumber = (val: bigint): number => Number(val > MAX_SAFE_BIG ? MAX_SAFE_BIG : val);

interface PositionAccumulator {
  shares: bigint;
  costBasis: bigint;
  lastTradePrice: number;
  lastTradeDate: string;
}

const SOURCE_PRIORITY: Record<string, number> = { manual: 3, api: 2, trade: 1 };

export function convertPriceToCurrency(
  price: number,
  priceCurrency: string | null | undefined,
  targetCurrency: string,
  date: string,
  ctx: CurrencyContext,
): number | null {
  const from = (priceCurrency || targetCurrency).toUpperCase();
  const to = targetCurrency.toUpperCase();
  if (from === to) return price;
  const found = ctx.rates.find(from, to, date);
  if (!found) return null;
  try {
    return convertMinor(price, minorUnits(from), minorUnits(to), found.rate);
  } catch {
    return null;
  }
}

/** Pick the latest EOD price per symbol on or before `asOfDate`, converted to `targetCurrency`. */
function latestPricesMap(
  symbols: string[],
  asOfDate: string,
  targetCurrency: string,
  ctx: CurrencyContext,
): Map<
  string,
  {
    price: number;
    rawPrice: number;
    rawCurrency: string | null;
    date: string;
    source: 'api' | 'manual' | 'trade';
  }
> {
  const result = new Map<
    string,
    {
      price: number;
      rawPrice: number;
      rawCurrency: string | null;
      date: string;
      source: 'api' | 'manual' | 'trade';
    }
  >();
  if (!symbols.length) return result;

  const rows = db
    .select()
    .from(tickerPrices)
    .where(and(inArray(tickerPrices.symbol, symbols), lte(tickerPrices.date, asOfDate)))
    .orderBy(desc(tickerPrices.date))
    .all();

  for (const row of rows) {
    const existing = result.get(row.symbol);
    if (existing && row.date < existing.date) continue;
    if (
      existing &&
      row.date === existing.date &&
      (SOURCE_PRIORITY[row.source] ?? 0) <= (SOURCE_PRIORITY[existing.source] ?? 0)
    ) {
      continue;
    }
    const converted = convertPriceToCurrency(
      row.price,
      row.currency,
      targetCurrency,
      row.date,
      ctx,
    );
    if (converted === null) continue;
    result.set(row.symbol, {
      price: converted,
      rawPrice: row.price,
      rawCurrency: row.currency,
      date: row.date,
      source: row.source as 'api' | 'manual' | 'trade',
    });
  }
  return result;
}

function accumulatePositions(
  rows: Array<{
    date: string;
    tradeType: string;
    symbol: string;
    quantity: string;
    price: number;
    fee: number;
  }>,
): Map<string, PositionAccumulator> {
  const map = new Map<string, PositionAccumulator>();
  for (const r of rows) {
    const qty = parseQuantityScaled(r.quantity);
    if (qty === null || qty <= 0n) continue;
    const pos = map.get(r.symbol) ?? {
      shares: 0n,
      costBasis: 0n,
      lastTradePrice: r.price,
      lastTradeDate: r.date,
    };
    pos.lastTradePrice = r.price;
    pos.lastTradeDate = r.date;

    if (r.tradeType === 'buy') {
      const tradeCost = BigInt(multiplyScaledByMinorUnits(qty, r.price)) + BigInt(r.fee);
      pos.shares += qty;
      pos.costBasis += tradeCost;
    } else if (r.tradeType === 'sell') {
      if (pos.shares > 0n) {
        const sold = qty > pos.shares ? pos.shares : qty;
        const removedCost = divRoundBigInt(pos.costBasis * sold, pos.shares);
        pos.costBasis = pos.costBasis > removedCost ? pos.costBasis - removedCost : 0n;
      }
      pos.shares = qty >= pos.shares ? 0n : pos.shares - qty;
      if (pos.shares === 0n) pos.costBasis = 0n;
    }
    map.set(r.symbol, pos);
  }
  return map;
}

/** Current holdings (non-zero positions) for one investment account as of `asOfDate`. */
export function accountHoldings(
  accountId: string,
  asOfDate = todayIso(),
  opts?: { includeFutureTrades?: boolean },
): Holding[] {
  const ctx = currencyContext();
  const targetCurrency = ctx.currencies.get(accountId) ?? ctx.budget ?? 'USD';
  const rows = db
    .select({
      date: transactions.date,
      tradeType: trades.tradeType,
      symbol: trades.symbol,
      quantity: trades.quantity,
      price: trades.price,
      fee: trades.fee,
    })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .where(
      opts?.includeFutureTrades
        ? eq(transactions.accountId, accountId)
        : and(eq(transactions.accountId, accountId), lte(transactions.date, asOfDate)),
    )
    .orderBy(asc(transactions.date), asc(transactions.createdAt), asc(transactions.id))
    .all();

  const positions = accumulatePositions(rows);
  const activeSymbols = [...positions.entries()]
    .filter(([, p]) => p.shares > 0n)
    .map(([sym]) => sym);
  if (!activeSymbols.length) return [];

  const priceMap = latestPricesMap(activeSymbols, asOfDate, targetCurrency, ctx);

  const holdings: Holding[] = [];
  for (const sym of activeSymbols.sort()) {
    const pos = positions.get(sym)!;
    const market = priceMap.get(sym);
    const latestPrice = market ? market.price : pos.lastTradePrice;
    const priceDate = market ? market.date : pos.lastTradeDate;
    const priceSource = market ? market.source : 'trade';
    const rawMarketValue = market
      ? multiplyScaledByMinorUnits(pos.shares, market.rawPrice)
      : multiplyScaledByMinorUnits(pos.shares, pos.lastTradePrice);
    const marketValue = market
      ? (convertPriceToCurrency(
          rawMarketValue,
          market.rawCurrency,
          targetCurrency,
          market.date,
          ctx,
        ) ?? multiplyScaledByMinorUnits(pos.shares, latestPrice))
      : rawMarketValue;
    const totalCost = toSafeNumber(pos.costBasis);
    const avgCost = toSafeNumber(divRoundBigInt(pos.costBasis * QUANTITY_SCALE, pos.shares));
    const unrealizedGain = marketValue - totalCost;
    const unrealizedGainPct =
      totalCost > 0 ? Math.round((unrealizedGain / totalCost) * 10_000) / 100 : null;

    holdings.push({
      symbol: sym,
      shares: formatQuantityScaled(pos.shares),
      avgCost,
      totalCost,
      latestPrice,
      priceDate,
      priceSource,
      marketValue,
      unrealizedGain,
      unrealizedGainPct,
    });
  }
  return holdings;
}

/** Exact scaled shares held for a single symbol in an account as of `asOfDate`. */
export function heldSharesForSymbol(
  accountId: string,
  symbol: string,
  asOfDate = todayIso(),
): bigint {
  const rows = db
    .select({
      date: transactions.date,
      tradeType: trades.tradeType,
      symbol: trades.symbol,
      quantity: trades.quantity,
      price: trades.price,
      fee: trades.fee,
    })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .where(
      and(
        eq(transactions.accountId, accountId),
        eq(trades.symbol, symbol),
        lte(transactions.date, asOfDate),
      ),
    )
    .orderBy(asc(transactions.date), asc(transactions.createdAt), asc(transactions.id))
    .all();

  return accumulatePositions(rows).get(symbol)?.shares ?? 0n;
}

/**
 * Validate chronologically that `symbol` in `accountId` never goes negative (oversold),
 * optionally simulating deleting (`excludeTxId`), inserting/updating (`overrideTx`), or appending (`extraTrades`).
 */
export function validateAccountSymbolPositions(
  accountId: string,
  symbol: string,
  opts?: {
    excludeTxId?: string;
    overrideTx?: {
      transactionId: string;
      date: string;
      createdAt?: string;
      tradeType: 'buy' | 'sell';
      quantity: string;
    };
    extraTrades?: Array<{
      transactionId: string;
      date: string;
      createdAt?: string;
      tradeType: 'buy' | 'sell';
      quantity: string;
    }>;
  },
): string | null {
  const dbRows = db
    .select({
      transactionId: transactions.id,
      date: transactions.date,
      createdAt: transactions.createdAt,
      tradeType: trades.tradeType,
      quantity: trades.quantity,
    })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .where(and(eq(transactions.accountId, accountId), eq(trades.symbol, symbol)))
    .orderBy(asc(transactions.date), asc(transactions.createdAt), asc(transactions.id))
    .all();

  const rows = dbRows
    .filter(
      (r) =>
        r.transactionId !== opts?.excludeTxId &&
        r.transactionId !== opts?.overrideTx?.transactionId,
    )
    .map((r) => ({ ...r }));

  if (opts?.overrideTx) {
    rows.push({
      transactionId: opts.overrideTx.transactionId,
      date: opts.overrideTx.date,
      createdAt: opts.overrideTx.createdAt ?? '9999-12-31 23:59:59',
      tradeType: opts.overrideTx.tradeType,
      quantity: opts.overrideTx.quantity,
    });
  }
  if (opts?.extraTrades) {
    for (const extra of opts.extraTrades) {
      rows.push({
        transactionId: extra.transactionId,
        date: extra.date,
        createdAt: extra.createdAt ?? '9999-12-31 23:59:59',
        tradeType: extra.tradeType,
        quantity: extra.quantity,
      });
    }
  }

  const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  rows.sort(
    (a, b) =>
      cmpStr(a.date, b.date) ||
      cmpStr(a.createdAt, b.createdAt) ||
      cmpStr(a.transactionId, b.transactionId),
  );

  let shares = 0n;
  for (const r of rows) {
    const qty = parseQuantityScaled(r.quantity);
    if (qty === null || qty <= 0n) continue;
    if (r.tradeType === 'buy') {
      shares += qty;
    } else if (r.tradeType === 'sell') {
      if (qty > shares) {
        return `Cannot sell ${r.quantity} shares of ${symbol} on ${r.date}: only ${formatQuantityScaled(shares)} held`;
      }
      shares -= qty;
    }
  }
  return null;
}

/** Total market value of holdings for one account as of `asOfDate`. */
export function accountHoldingsValue(
  accountId: string,
  asOfDate = todayIso(),
  opts?: { includeFutureTrades?: boolean },
): number {
  return accountHoldings(accountId, asOfDate, opts).reduce((sum, h) => sum + h.marketValue, 0);
}

/** Batch holdings market value for all open investment accounts as of `asOfDate`. */
export function allInvestmentHoldingsValues(
  asOfDate = todayIso(),
  opts?: { includeFutureTrades?: boolean },
): Map<string, number> {
  const ctx = currencyContext();
  return (
    investmentHoldingsTimelineForPeriods(
      [
        {
          key: asOfDate,
          positionDate: opts?.includeFutureTrades ? '9999-12-31' : asOfDate,
          priceDate: asOfDate,
        },
      ],
      ctx,
    ).get(asOfDate) ?? new Map<string, number>()
  );
}

/**
 * Batch holdings market value (in each account's currency) for every investment account
 * across a sorted list of `dates`, using 2 queries total instead of N+1 per-date queries.
 */
export function investmentHoldingsTimeline(
  dates: string[],
  ctx: CurrencyContext = currencyContext(),
): Map<string, Map<string, number>> {
  return investmentHoldingsTimelineForPeriods(
    dates.map((d) => ({ key: d, positionDate: d, priceDate: d })),
    ctx,
  );
}

export function investmentHoldingsTimelineForPeriods(
  periods: Array<{ key: string; positionDate: string; priceDate: string }>,
  ctx: CurrencyContext = currencyContext(),
): Map<string, Map<string, number>> {
  const timeline = new Map<string, Map<string, number>>();
  for (const p of periods) timeline.set(p.key, new Map<string, number>());
  if (!periods.length) return timeline;

  const sortedPeriods = [...periods].sort((a, b) =>
    a.positionDate < b.positionDate ? -1 : a.positionDate > b.positionDate ? 1 : 0,
  );
  const maxPositionDate = sortedPeriods[sortedPeriods.length - 1].positionDate;
  const maxPriceDate = sortedPeriods.reduce(
    (m, p) => (p.priceDate > m ? p.priceDate : m),
    sortedPeriods[0].priceDate,
  );

  const tradeRows = db
    .select({
      accountId: transactions.accountId,
      accountType: accounts.type,
      date: transactions.date,
      tradeType: trades.tradeType,
      symbol: trades.symbol,
      quantity: trades.quantity,
      price: trades.price,
      fee: trades.fee,
    })
    .from(trades)
    .innerJoin(transactions, eq(trades.transactionId, transactions.id))
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(lte(transactions.date, maxPositionDate))
    .orderBy(asc(transactions.date), asc(transactions.createdAt), asc(transactions.id))
    .all()
    .filter((r) => isInvestmentType(r.accountType));

  if (!tradeRows.length) return timeline;

  const allSymbols = [...new Set(tradeRows.map((r) => r.symbol))];
  const priceRows = db
    .select()
    .from(tickerPrices)
    .where(and(inArray(tickerPrices.symbol, allSymbols), lte(tickerPrices.date, maxPriceDate)))
    .orderBy(asc(tickerPrices.date))
    .all();

  const pricesBySymbol = new Map<string, typeof priceRows>();
  for (const p of priceRows) {
    const list = pricesBySymbol.get(p.symbol) ?? [];
    list.push(p);
    pricesBySymbol.set(p.symbol, list);
  }
  for (const list of pricesBySymbol.values()) {
    list.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (SOURCE_PRIORITY[a.source] ?? 0) - (SOURCE_PRIORITY[b.source] ?? 0),
    );
  }

  const tradesByAccount = new Map<string, typeof tradeRows>();
  for (const r of tradeRows) {
    const list = tradesByAccount.get(r.accountId) ?? [];
    list.push(r);
    tradesByAccount.set(r.accountId, list);
  }

  for (const [acctId, acctTrades] of tradesByAccount) {
    const targetCurrency = ctx.currencies.get(acctId) ?? ctx.budget ?? 'USD';
    const posMap = new Map<string, { shares: bigint; lastTradePrice: number }>();
    let tradeIdx = 0;

    for (const period of sortedPeriods) {
      while (tradeIdx < acctTrades.length && acctTrades[tradeIdx].date <= period.positionDate) {
        const r = acctTrades[tradeIdx++];
        const qty = parseQuantityScaled(r.quantity);
        if (qty === null || qty <= 0n) continue;
        const pos = posMap.get(r.symbol) ?? { shares: 0n, lastTradePrice: r.price };
        pos.lastTradePrice = r.price;
        if (r.tradeType === 'buy') pos.shares += qty;
        else if (r.tradeType === 'sell') pos.shares = qty >= pos.shares ? 0n : pos.shares - qty;
        posMap.set(r.symbol, pos);
      }

      let total = 0;
      for (const [sym, pos] of posMap) {
        if (pos.shares <= 0n) continue;
        let chosen: { price: number; currency: string | null; date: string } | null = null;
        const symPrices = pricesBySymbol.get(sym);
        if (symPrices) {
          for (let i = symPrices.length - 1; i >= 0; i--) {
            const p = symPrices[i];
            if (p.date > period.priceDate) continue;
            if (convertPriceToCurrency(p.price, p.currency, targetCurrency, p.date, ctx) !== null) {
              chosen = p;
              break;
            }
          }
        }
        if (chosen) {
          const rawTotal = multiplyScaledByMinorUnits(pos.shares, chosen.price);
          total +=
            convertPriceToCurrency(rawTotal, chosen.currency, targetCurrency, chosen.date, ctx) ??
            0;
        } else {
          total += multiplyScaledByMinorUnits(pos.shares, pos.lastTradePrice);
        }
      }
      timeline.get(period.key)!.set(acctId, total);
    }
  }

  return timeline;
}
