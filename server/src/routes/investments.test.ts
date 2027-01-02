import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { db } from '../db/index.js';
import { budgetSettings, exchangeRates, tickerPrices } from '../db/schema.js';
import { accountsRouter } from './accounts.js';
import { transactionsRouter } from './transactions.js';
import { investmentsRouter, registerPriceUrlChecker } from './investments.js';
import { reportsRouter } from './reports.js';
import { createBackup, parseBackup, restoreBackup } from '../services/backupService.js';
import { assertSafeUrl } from '../services/safeFetch.js';
import { ratesChanged } from '../services/mainAmountService.js';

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
    const { body: afterRestore } = await req(
      'GET',
      `/investments/accounts/${brokerage.id}/holdings`,
    );
    expect(afterRestore).toHaveLength(2);
  });

  it('links, updates, and unlinks a trade on an existing transaction (e.g. unrecognised CSV sell)', async () => {
    const { body: brokerage } = await req('POST', '/accounts', {
      name: 'CSV Brokerage',
      type: 'investment',
      startingBalance: 100_000,
    });
    const { body: checking } = await req('POST', '/accounts', {
      name: 'CSV Checking',
      type: 'checking',
      startingBalance: 100_000,
    });

    // Plain CSV-imported buy and sell without trade metadata
    const { body: buyTx } = await req('POST', '/transactions', {
      accountId: brokerage.id,
      date: '2026-03-01',
      amount: -30_000,
      payeeName: 'BOUGHT 2 NVDA',
    });
    const { body: sellTx } = await req('POST', '/transactions', {
      accountId: brokerage.id,
      date: '2026-03-10',
      amount: 17_500,
      payeeName: 'SOLD 1 NVDA',
    });
    const { body: checkingTx } = await req('POST', '/transactions', {
      accountId: checking.id,
      date: '2026-03-10',
      amount: 5_000,
      payeeName: 'Refund',
    });

    // Rejects linking trade on non-investment account or wrong cash sign
    expect(
      (
        await req('PUT', `/investments/transactions/${checkingTx.id}/trade`, {
          tradeType: 'sell',
          symbol: 'NVDA',
          quantity: '1',
          price: 5_000,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PUT', `/investments/transactions/${sellTx.id}/trade`, {
          tradeType: 'buy',
          symbol: 'NVDA',
          quantity: '1',
          price: 17_500,
        })
      ).status,
    ).toBe(400);

    // Link buy first, then sell
    const linkBuy = await req('PUT', `/investments/transactions/${buyTx.id}/trade`, {
      tradeType: 'buy',
      symbol: 'NVDA',
      assetType: 'Stock',
      quantity: '2',
      price: 15_000,
      fee: 0,
    });
    expect(linkBuy.status).toBe(200);
    expect(linkBuy.body).toMatchObject({ symbol: 'NVDA', tradeType: 'buy', quantity: '2' });

    // Oversell rejected
    expect(
      (
        await req('PUT', `/investments/transactions/${sellTx.id}/trade`, {
          tradeType: 'sell',
          symbol: 'NVDA',
          quantity: '3',
          price: 17_500,
        })
      ).status,
    ).toBe(400);

    // Valid sell link succeeds and updates holdings
    const linkSell = await req('PUT', `/investments/transactions/${sellTx.id}/trade`, {
      tradeType: 'sell',
      symbol: 'NVDA',
      assetType: 'Stock',
      quantity: '1',
      price: 17_500,
      fee: 0,
    });
    expect(linkSell.status).toBe(200);

    let holdingsRes = await req('GET', `/investments/accounts/${brokerage.id}/holdings`);
    expect(holdingsRes.body).toHaveLength(1);
    expect(holdingsRes.body[0]).toMatchObject({ symbol: 'NVDA', shares: '1' });

    // Update sell quantity in-place (accounts for existing sell quantity)
    const updateSell = await req('PUT', `/investments/transactions/${sellTx.id}/trade`, {
      tradeType: 'sell',
      symbol: 'NVDA',
      assetType: 'Stock',
      quantity: '2',
      price: 8_750,
      fee: 0,
    });
    expect(updateSell.status).toBe(200);
    holdingsRes = await req('GET', `/investments/accounts/${brokerage.id}/holdings`);
    expect(holdingsRes.body).toHaveLength(0);

    // Unlink sell restores 2 shares held
    const unlinkSell = await req('DELETE', `/investments/transactions/${sellTx.id}/trade`);
    expect(unlinkSell.status).toBe(200);
    holdingsRes = await req('GET', `/investments/accounts/${brokerage.id}/holdings`);
    expect(holdingsRes.body[0]).toMatchObject({ symbol: 'NVDA', shares: '2' });

    // Guard PUT /transactions/:id and DELETE /transactions/:id on trade-linked rows
    expect((await req('PUT', `/transactions/${buyTx.id}`, { accountId: checking.id })).status).toBe(
      400,
    );
    expect((await req('PUT', `/transactions/${buyTx.id}`, { amount: 100 })).status).toBe(400);
    expect(
      (
        await req('PUT', `/transactions/${buyTx.id}`, {
          trade: { tradeType: 'buy', symbol: 'NVDA', quantity: '1', price: 100 },
        })
      ).status,
    ).toBe(400);

    // Re-link sell, then deleting the buy must be rejected because sell depends on it
    expect(
      (
        await req('PUT', `/investments/transactions/${sellTx.id}/trade`, {
          tradeType: 'sell',
          symbol: 'NVDA',
          quantity: '2',
          price: 8_750,
          fee: 0,
        })
      ).status,
    ).toBe(200);
    expect((await req('DELETE', `/transactions/${buyTx.id}`)).status).toBe(400);
  });

  it('enforces import/confirm trade checks, price settings URL safety, symbol latest tie-break, and currency conversion', async () => {
    registerPriceUrlChecker((u) => {
      assertSafeUrl(u);
    });

    const { body: brokerage } = await req('POST', '/accounts', {
      name: 'FX Brokerage',
      type: 'investment',
      startingBalance: 100_000,
    });

    // Reject import/confirm with wrong sign or oversell
    expect(
      (
        await req('POST', '/transactions/import/confirm', {
          accountId: brokerage.id,
          rows: [
            {
              date: '2026-04-01',
              amount: 10_000,
              importedId: 'bad-buy',
              trade: { tradeType: 'buy', symbol: 'SAP', quantity: '1', price: 10_000, fee: 0 },
            },
          ],
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await req('POST', '/transactions/import/confirm', {
          accountId: brokerage.id,
          rows: [
            {
              date: '2026-04-02',
              amount: 10_000,
              importedId: 'oversell-sap',
              trade: { tradeType: 'sell', symbol: 'SAP', quantity: '1', price: 10_000, fee: 0 },
            },
          ],
        })
      ).status,
    ).toBe(400);

    // Valid buy in USD, with EUR ticker price converted via exchange_rates
    await req('POST', '/transactions', {
      accountId: brokerage.id,
      date: '2026-04-01',
      amount: -10_000,
      trade: {
        tradeType: 'buy',
        symbol: 'SAP',
        assetType: 'Stock',
        quantity: '1',
        price: 10_000,
        fee: 0,
      },
    });
    db.insert(exchangeRates)
      .values({
        id: 'er-eur-usd',
        date: '2026-04-05',
        base: 'EUR',
        quote: 'USD',
        rate: '1.1',
        source: 'manual',
      })
      .run();
    ratesChanged();
    db.insert(tickerPrices)
      .values([
        {
          id: 'api:2026-04-05:SAP',
          symbol: 'SAP',
          date: '2026-04-05',
          price: 10_000,
          currency: 'EUR',
          source: 'api',
        },
        {
          id: 'manual:2026-04-05:SAP',
          symbol: 'SAP',
          date: '2026-04-05',
          price: 12_000,
          currency: 'EUR',
          source: 'manual',
        },
      ])
      .run();

    // latest endpoint validates symbol and prefers manual > api on same date
    expect((await req('GET', '/investments/prices/bad$sym/latest')).status).toBe(400);
    const latest = await req('GET', '/investments/prices/SAP/latest');
    expect(latest.status).toBe(200);
    expect(latest.body).toMatchObject({ symbol: 'SAP', price: 12_000, source: 'manual' });

    const latestInUsd = await req('GET', '/investments/prices/SAP/latest?currency=USD');
    expect(latestInUsd.status).toBe(200);
    expect(latestInUsd.body).toMatchObject({
      symbol: 'SAP',
      price: 13_200,
      currency: 'USD',
      source: 'manual',
    });

    // Holdings converts EUR 120.00 -> USD 132.00 (13200 cents)
    const holdings = await req(
      'GET',
      `/investments/accounts/${brokerage.id}/holdings?asOf=2026-04-05`,
    );
    expect(holdings.body[0]).toMatchObject({
      symbol: 'SAP',
      latestPrice: 13_200,
      marketValue: 13_200,
    });

    // Net worth timeline includes holdings
    const nw = await req('GET', '/reports/net-worth?from=2026-04&to=2026-04');
    expect(nw.status).toBe(200);
    expect(nw.body[0].assets).toBeGreaterThanOrEqual(13_200);

    // Malformed refresh body and invalid asOf date return 400
    expect((await req('POST', '/investments/prices/refresh', { symbol: 123 })).status).toBe(400);
    expect(
      (await req('GET', `/investments/accounts/${brokerage.id}/holdings?asOf=not-a-date`)).status,
    ).toBe(400);

    // Trade value overflow is rejected by schema before any write
    expect(
      (
        await req('POST', '/transactions', {
          accountId: brokerage.id,
          date: '2026-04-05',
          amount: -100,
          trade: { tradeType: 'buy', symbol: 'SAP', quantity: '1000000', price: 1e13, fee: 0 },
        })
      ).status,
    ).toBe(400);

    // Price settings rejects private URL and clears error when disabled
    expect(
      (await req('PUT', '/investments/prices/settings', { url: 'https://127.0.0.1/prices' }))
        .status,
    ).toBe(400);
    db.update(budgetSettings).set({ pricesLastError: 'old error' }).run();
    const disabled = await req('PUT', '/investments/prices/settings', { enabled: false });
    expect(disabled.status).toBe(200);
    expect(disabled.body.lastError).toBeNull();

    // Changing account type away from investment requires confirmation when trades exist
    const blockedType = await req('PUT', `/accounts/${brokerage.id}`, { type: 'checking' });
    expect(blockedType.status).toBe(409);
    expect(blockedType.body.code).toBe('ACCOUNT_HAS_TRADES');
    expect(blockedType.body.tradeCount).toBeGreaterThan(0);

    const confirmedType = await req('PUT', `/accounts/${brokerage.id}`, {
      type: 'checking',
      confirmUnlinkTrades: true,
    });
    expect(confirmedType.status).toBe(200);
    expect(confirmedType.body.type).toBe('checking');
    expect(confirmedType.body.holdingsValue).toBe(0);
  });

  it('computes currencyDifference on cashBalance only (not holdingsValue) for FX investment accounts', async () => {
    const today = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    db.delete(budgetSettings).run();
    db.insert(budgetSettings).values({ id: 'budget', currency: 'USD' }).run();
    db.insert(exchangeRates)
      .values({
        id: `manual:${today}:EUR:USD`,
        date: today,
        base: 'EUR',
        quote: 'USD',
        rate: '1.2',
        source: 'manual',
      })
      .onConflictDoNothing()
      .run();
    ratesChanged();

    const { body: eurInv } = await req('POST', '/accounts', {
      name: 'EUR Brokerage',
      type: 'investment',
      currency: 'EUR',
      startingBalance: 0,
    });
    await req('POST', '/transactions', {
      accountId: eurInv.id,
      date: today,
      amount: 100_000,
    });
    await req('POST', '/transactions', {
      accountId: eurInv.id,
      date: today,
      amount: -50_000,
      trade: { tradeType: 'buy', symbol: 'ASML', quantity: '1', price: 50_000, fee: 0 },
    });

    const accts = await req('GET', '/accounts');
    const row = (
      accts.body as Array<{ id: string; currencyDifference: number | null; holdingsValue: number }>
    ).find((a) => a.id === eurInv.id)!;
    expect(row.holdingsValue).toBe(50_000);
    expect(row.currencyDifference).toBe(0);
  });
});
