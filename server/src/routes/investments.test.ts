import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { db } from '../db/index.js';
import { accountsRouter } from './accounts.js';
import { transactionsRouter } from './transactions.js';
import { investmentsRouter } from './investments.js';
import { reportsRouter } from './reports.js';
import { createBackup, parseBackup, restoreBackup } from '../services/backupService.js';

let server: Server;
let base: string;

beforeAll(async () => {
  migrate(db, { migrationsFolder: 'src/db/migrations' });
  const app = express();
  app.use(express.json());
  app.use('/api/accounts', accountsRouter);
  app.use('/api/transactions', transactionsRouter);
  app.use('/api/investments', investmentsRouter);
  app.use('/api/reports', reportsRouter);
  server = await new Promise<Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(() => server.close());

async function req(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('investment trading and holdings', () => {
  it('tracks cash, buys/sells, holdings valuation, EOD prices, mixed CSV import, and backup', async () => {
    const { body: checking } = await req('POST', '/accounts', {
      name: 'Checking',
      type: 'checking',
      startingBalance: 200_000, // $2,000.00
    });
    const { body: brokerage } = await req('POST', '/accounts', {
      name: 'Brokerage',
      type: 'investment',
      startingBalance: 0,
    });

    // Transfer $1,000.00 to Brokerage
    await req('POST', '/transactions/transfer', {
      fromAccountId: checking.id,
      toAccountId: brokerage.id,
      date: '2026-01-05',
      amount: 100_000,
    });

    // Buy 2.5 AAPL @ $150.00 + $5.00 fee => -$380.00 cash
    const buyRes = await req('POST', '/transactions', {
      accountId: brokerage.id,
      date: '2026-01-10',
      amount: -38_000,
      trade: {
        tradeType: 'buy',
        symbol: 'AAPL',
        assetType: 'Stock',
        quantity: '2.5',
        price: 15_000,
        fee: 500,
      },
    });
    expect(buyRes.status).toBe(201);
    expect(buyRes.body.payeeName).toBe('AAPL');
    expect(buyRes.body.trade).toMatchObject({
      symbol: 'AAPL',
      assetType: 'Stock',
      quantity: '2.5',
      price: 15_000,
    });

    // Check account cash + holdings before EOD price update
    let acctRes = await req('GET', '/accounts');
    let brok = acctRes.body.find((a: { id: string }) => a.id === brokerage.id);
    expect(brok.cashBalance).toBe(62_000); // $620.00
    expect(brok.holdingsValue).toBe(37_500); // 2.5 * $150 = $375.00
    expect(brok.balance).toBe(99_500); // $995.00 ($5 fee)

    // Update EOD price of AAPL to $160.00
    const priceRes = await req('POST', '/investments/prices', {
      symbol: 'AAPL',
      date: '2026-01-15',
      price: 16_000,
    });
    expect(priceRes.status).toBe(201);

    const { body: holdings } = await req('GET', `/investments/accounts/${brokerage.id}/holdings`);
    expect(holdings).toHaveLength(1);
    expect(holdings[0]).toMatchObject({
      symbol: 'AAPL',
      shares: '2.5',
      totalCost: 38_000,
      latestPrice: 16_000,
      marketValue: 40_000,
      unrealizedGain: 2_000,
    });

    // Sell 0.5 AAPL @ $160.00 => +$80.00 cash
    const sellRes = await req('POST', '/transactions', {
      accountId: brokerage.id,
      date: '2026-01-20',
      amount: 8_000,
      trade: {
        tradeType: 'sell',
        symbol: 'AAPL',
        quantity: '0.5',
        price: 16_000,
        fee: 0,
      },
    });
    expect(sellRes.status).toBe(201);

    // Selling more shares than held is rejected
    const oversellRes = await req('POST', '/transactions', {
      accountId: brokerage.id,
      date: '2026-01-21',
      amount: 48_000,
      trade: {
        tradeType: 'sell',
        symbol: 'AAPL',
        quantity: '3',
        price: 16_000,
        fee: 0,
      },
    });
    expect(oversellRes.status).toBe(400);

    // Mixed CSV import: 1 Buy VTI + 1 Dividend AAPL
    const importRes = await req('POST', '/transactions/import/confirm', {
      accountId: brokerage.id,
      rows: [
        {
          date: '2026-02-01',
          amount: -20_000,
          importedId: 'imp-buy-vti-1',
          trade: {
            tradeType: 'buy',
            symbol: 'VTI',
            assetType: 'ETF',
            quantity: '1',
            price: 20_000,
            fee: 0,
          },
        },
        {
          date: '2026-02-15',
          amount: 1_250,
          payeeName: 'Dividend (AAPL)',
          importedId: 'imp-div-aapl-1',
        },
      ],
    });
    expect(importRes.status).toBe(200);
    expect(importRes.body).toEqual({ imported: 2, skipped: 0 });

    acctRes = await req('GET', '/accounts');
    brok = acctRes.body.find((a: { id: string }) => a.id === brokerage.id);
    // Cash: 62000 + 8000 - 20000 + 1250 = 51250
    expect(brok.cashBalance).toBe(51_250);
    // Holdings: 2.0 AAPL @ 16000 (32000) + 1 VTI @ 20000 (20000) = 52000
    expect(brok.holdingsValue).toBe(52_000);
    expect(brok.balance).toBe(103_250);

    // Backup & restore round-trip preserves trades and tickerPrices
    const backup = createBackup();
    const parsed = parseBackup(backup);
    expect(parsed.trades.length).toBeGreaterThanOrEqual(3);
    expect(parsed.tickerPrices.length).toBeGreaterThanOrEqual(1);
    restoreBackup(parsed);
    const { body: afterRestore } = await req('GET', `/investments/accounts/${brokerage.id}/holdings`);
    expect(afterRestore).toHaveLength(2);
  });
});
