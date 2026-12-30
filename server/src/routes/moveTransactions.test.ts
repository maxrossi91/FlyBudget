import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, budgetSettings, exchangeRates, transactions } from '../db/schema.js';
import { ratesChanged } from '../services/mainAmountService.js';
import { accountsRouter } from './accounts.js';
import { transactionsRouter } from './transactions.js';

let server: Server;
let base: string;

beforeAll(async () => {
  migrate(db, { migrationsFolder: 'src/db/migrations' });
  const app = express();
  app.use(express.json());
  app.use('/api/accounts', accountsRouter);
  app.use('/api/transactions', transactionsRouter);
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
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

describe('PUT /api/transactions/:id (move account)', () => {
  it('validates accountId changes, propagates to split parts, and supports allowClosed for undo', async () => {
    const { body: a1 } = await req('POST', '/accounts', {
      name: 'Put A1',
      type: 'checking',
      startingBalance: 0,
    });
    const { body: a2 } = await req('POST', '/accounts', {
      name: 'Put A2',
      type: 'checking',
      startingBalance: 0,
    });
    const { body: closed } = await req('POST', '/accounts', {
      name: 'Put Closed',
      type: 'checking',
      startingBalance: 0,
    });
    db.update(accounts).set({ closedAt: '2026-01-01' }).where(eq(accounts.id, closed.id)).run();

    const { body: split } = await req('POST', '/transactions', {
      accountId: a1.id,
      date: '2026-09-01',
      amount: -4_000,
      splits: [
        { amount: -2_500, categoryId: null },
        { amount: -1_500, categoryId: null },
      ],
    });
    const { body: pair } = await req('POST', '/transactions/transfer', {
      fromAccountId: a1.id,
      toAccountId: a2.id,
      date: '2026-09-02',
      amount: 1_000,
    });

    expect((await req('PUT', `/transactions/${split.id}`, { accountId: closed.id })).status).toBe(
      400,
    );
    expect(
      (await req('PUT', `/transactions/${split.children[0].id}`, { accountId: a2.id })).status,
    ).toBe(400);
    expect((await req('PUT', `/transactions/${pair[0].id}`, { accountId: a2.id })).status).toBe(
      400,
    );

    const ok = await req('PUT', `/transactions/${split.id}`, { accountId: a2.id });
    expect(ok.status).toBe(200);
    const childrenAfter = db
      .select()
      .from(transactions)
      .where(eq(transactions.parentTransactionId, split.id))
      .all();
    expect(childrenAfter.every((c) => c.accountId === a2.id)).toBe(true);

    const allowClosed = await req('PUT', `/transactions/${split.id}`, {
      accountId: closed.id,
      allowClosed: true,
    });
    expect(allowClosed.status).toBe(200);

    db.update(transactions)
      .set({ reconciled: 1 })
      .where(eq(transactions.id, split.children[0].id))
      .run();
    expect((await req('PUT', `/transactions/${split.id}`, { accountId: a1.id })).status).toBe(403);
  });

  it('recomputes mainAmount across currencies and clears it when moving to budget currency', async () => {
    db.delete(budgetSettings).run();
    db.insert(budgetSettings).values({ id: 'default', currency: 'USD' }).run();
    db.insert(exchangeRates)
      .values({
        id: 'manual:2026-08-01:EUR:USD',
        date: '2026-08-01',
        base: 'EUR',
        quote: 'USD',
        rate: '1.2',
        source: 'manual',
      })
      .onConflictDoNothing()
      .run();
    ratesChanged();

    const { body: usdAcct } = await req('POST', '/accounts', {
      name: 'USD Acct',
      type: 'checking',
      currency: 'USD',
      startingBalance: 0,
    });
    const { body: eurAcct } = await req('POST', '/accounts', {
      name: 'EUR Acct',
      type: 'checking',
      currency: 'EUR',
      startingBalance: 0,
    });

    const { body: tx } = await req('POST', '/transactions', {
      accountId: usdAcct.id,
      date: '2026-08-01',
      amount: -10_000,
    });

    const toEur = await req('PUT', `/transactions/${tx.id}`, { accountId: eurAcct.id });
    expect(toEur.status).toBe(200);
    const inEur = db.select().from(transactions).where(eq(transactions.id, tx.id)).get()!;
    expect(inEur.mainAmount).toBe(-12_000);
    expect(inEur.mainAmountSource).toBe('rate');

    const backToUsd = await req('PUT', `/transactions/${tx.id}`, { accountId: usdAcct.id });
    expect(backToUsd.status).toBe(200);
    const inUsd = db.select().from(transactions).where(eq(transactions.id, tx.id)).get()!;
    expect(inUsd.mainAmount).toBeNull();
    expect(inUsd.mainAmountSource).toBeNull();
  });
});
