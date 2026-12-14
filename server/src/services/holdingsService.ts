import { and, asc, desc, eq, inArray, lte } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, tickerPrices, trades, transactions } from '../db/schema.js';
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

interface PositionAccumulator {
  shares: bigint;
  costBasis: number;
  lastTradePrice: number;
  lastTradeDate: string;
}

const SOURCE_PRIORITY: Record<string, number> = { manual: 3, api: 2, trade: 1 };

/** Pick the latest EOD price per symbol on or before `asOfDate`. */
function latestPricesMap(
  symbols: string[],
  asOfDate: string,
): Map<string, { price: number; date: string; source: 'api' | 'manual' | 'trade' }> {
  const result = new Map<string, { price: number; date: string; source: 'api' | 'manual' | 'trade' }>();
  if (!symbols.length) return result;

  const rows = db
    .select()
    .from(tickerPrices)
    .where(and(inArray(tickerPrices.symbol, symbols), lte(tickerPrices.date, asOfDate)))
    .orderBy(desc(tickerPrices.date))
    .all();

  for (const row of rows) {
    const existing = result.get(row.symbol);
    if (!existing) {
      result.set(row.symbol, {
        price: row.price,
        date: row.date,
        source: row.source as 'api' | 'manual' | 'trade',
      });
    } else if (
      row.date === existing.date &&
      (SOURCE_PRIORITY[row.source] ?? 0) > (SOURCE_PRIORITY[existing.source] ?? 0)
    ) {
      result.set(row.symbol, {
        price: row.price,
        date: row.date,
        source: row.source as 'api' | 'manual' | 'trade',
      });
    }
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
      costBasis: 0,
      lastTradePrice: r.price,
      lastTradeDate: r.date,
    };
    pos.lastTradePrice = r.price;
    pos.lastTradeDate = r.date;

    if (r.tradeType === 'buy') {
      const tradeCost = multiplyScaledByMinorUnits(qty, r.price) + r.fee;
      pos.shares += qty;
      pos.costBasis += tradeCost;
    } else if (r.tradeType === 'sell') {
      if (pos.shares > 0n) {
        const sold = qty > pos.shares ? pos.shares : qty;
        const removedCost = Number(
          divRoundBigInt(BigInt(pos.costBasis) * sold, pos.shares),
        );
        pos.costBasis = Math.max(0, pos.costBasis - removedCost);
      }
      pos.shares = qty >= pos.shares ? 0n : pos.shares - qty;
      if (pos.shares === 0n) pos.costBasis = 0;
    }
    map.set(r.symbol, pos);
  }
  return map;
}

/** Current holdings (non-zero positions) for one investment account as of `asOfDate`. */
export function accountHoldings(
  accountId: string,
  asOfDate = new Date().toISOString().slice(0, 10),
): Holding[] {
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
    .where(and(eq(transactions.accountId, accountId), lte(transactions.date, asOfDate)))
    .orderBy(asc(transactions.date), asc(transactions.createdAt))
    .all();

  const positions = accumulatePositions(rows);
  const activeSymbols = [...positions.entries()]
    .filter(([, p]) => p.shares > 0n)
    .map(([sym]) => sym);
  if (!activeSymbols.length) return [];

  const priceMap = latestPricesMap(activeSymbols, asOfDate);

  const holdings: Holding[] = [];
  for (const sym of activeSymbols.sort()) {
    const pos = positions.get(sym)!;
    const market = priceMap.get(sym);
    const latestPrice = market ? market.price : pos.lastTradePrice;
    const priceDate = market ? market.date : pos.lastTradeDate;
    const priceSource = market ? market.source : 'trade';
    const marketValue = multiplyScaledByMinorUnits(pos.shares, latestPrice);
    const avgCost = Number(divRoundBigInt(BigInt(pos.costBasis) * QUANTITY_SCALE, pos.shares));
    const unrealizedGain = marketValue - pos.costBasis;
    const unrealizedGainPct =
      pos.costBasis > 0 ? Math.round((unrealizedGain / pos.costBasis) * 10_000) / 100 : null;

    holdings.push({
      symbol: sym,
      shares: formatQuantityScaled(pos.shares),
      avgCost,
      totalCost: pos.costBasis,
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
  asOfDate = new Date().toISOString().slice(0, 10),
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
    .orderBy(asc(transactions.date), asc(transactions.createdAt))
    .all();

  return accumulatePositions(rows).get(symbol)?.shares ?? 0n;
}

/** Total market value of holdings for one account as of `asOfDate`. */
export function accountHoldingsValue(
  accountId: string,
  asOfDate = new Date().toISOString().slice(0, 10),
): number {
  return accountHoldings(accountId, asOfDate).reduce((sum, h) => sum + h.marketValue, 0);
}

/** Batch holdings market value for all open investment accounts as of `asOfDate`. */
export function allInvestmentHoldingsValues(
  asOfDate = new Date().toISOString().slice(0, 10),
): Map<string, number> {
  const result = new Map<string, number>();
  const rows = db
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
    .where(lte(transactions.date, asOfDate))
    .orderBy(asc(transactions.date), asc(transactions.createdAt))
    .all();

  if (!rows.length) return result;

  const byAccount = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!isInvestmentType(r.accountType)) continue;
    const list = byAccount.get(r.accountId) ?? [];
    list.push(r);
    byAccount.set(r.accountId, list);
  }

  const positionsByAccount = new Map<string, Map<string, PositionAccumulator>>();
  const allSymbols = new Set<string>();
  for (const [acctId, acctRows] of byAccount) {
    const posMap = accumulatePositions(acctRows);
    positionsByAccount.set(acctId, posMap);
    for (const [sym, pos] of posMap) {
      if (pos.shares > 0n) allSymbols.add(sym);
    }
  }

  const priceMap = latestPricesMap([...allSymbols], asOfDate);

  for (const [acctId, posMap] of positionsByAccount) {
    let total = 0;
    for (const [sym, pos] of posMap) {
      if (pos.shares <= 0n) continue;
      const latestPrice = priceMap.get(sym)?.price ?? pos.lastTradePrice;
      total += multiplyScaledByMinorUnits(pos.shares, latestPrice);
    }
    result.set(acctId, total);
  }

  return result;
}
