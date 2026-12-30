import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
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

describe('POST /api/transactions/move', () => {
  it('moves plain and split-parent transactions and skips reconciled, transfers, split parts, and same-account', async () => {
    const { body: acctA } = await req('POST', '/accounts', {
      name: 'Checking A',
      type: 'checking',
      startingBalance: 100_000,
    });
    const { body: acctB } = await req('POST', '/accounts', {
      name: 'Checking B',
      type: 'checking',
      startingBalance: 50_000,
    });
    const { body: closedAcct } = await req('POST', '/accounts', {
      name: 'Closed',
      type: 'checking',
      startingBalance: 0,
    });
    db.update(accounts).set({ closedAt: '2026-01-01' }).where(eq(accounts.id, closedAcct.id)).run();

    const { body: plain } = await req('POST', '/transactions', {
      accountId: acctA.id,
      date: '2026-05-01',
      amount: -2_500,
      payeeName: 'Coffee',
    });
    const { body: splitParent } = await req('POST', '/transactions', {
      accountId: acctA.id,
      date: '2026-05-02',
      amount: -5_000,
      splits: [
        { amount: -3_000, categoryId: null },
        { amount: -2_000, categoryId: null },
      ],
    });
    const { body: reconciledTx } = await req('POST', '/transactions', {
      accountId: acctA.id,
      date: '2026-05-03',
      amount: -1_000,
    });
    db.update(transactions)
      .set({ reconciled: 1 })
      .where(eq(transactions.id, reconciledTx.id))
      .run();
    ratesChanged();

    const { body: transferPair } = await req('POST', '/transactions/transfer', {
      fromAccountId: acctA.id,
      toAccountId: acctB.id,
      date: '2026-05-04',
      amount: 10_000,
    });
    const { body: alreadyInB } = await req('POST', '/transactions', {
      accountId: acctB.id,
      date: '2026-05-05',
      amount: -500,
    });

    expect(
      (await req('POST', '/transactions/move', { ids: [plain.id], targetAccountId: 'missing' }))
        .status,
    ).toBe(404);
    expect(
      (await req('POST', '/transactions/move', { ids: [plain.id], targetAccountId: closedAcct.id }))
        .status,
    ).toBe(400);

    const res = await req('POST', '/transactions/move', {
      ids: [
        plain.id,
        splitParent.id,
        splitParent.children[0].id,
        reconciledTx.id,
        transferPair[0].id,
        alreadyInB.id,
        'missing-id',
      ],
      targetAccountId: acctB.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.moved).toEqual([
      { id: plain.id, previousAccountId: acctA.id },
      { id: splitParent.id, previousAccountId: acctA.id },
    ]);
    expect(res.body.skipped).toEqual([
      { id: splitParent.children[0].id, reason: 'split_part' },
      { id: reconciledTx.id, reason: 'reconciled' },
      { id: transferPair[0].id, reason: 'transfer' },
      { id: alreadyInB.id, reason: 'same_account' },
      { id: 'missing-id', reason: 'not_found' },
    ]);

    const childrenAfter = db
      .select()
      .from(transactions)
      .where(eq(transactions.parentTransactionId, splitParent.id))
      .all();
    expect(childrenAfter.every((c) => c.accountId === acctB.id)).toBe(true);
  });

  it('conserves total net worth across arbitrary moves (property-based)', async () => {
    const { body: acct1 } = await req('POST', '/accounts', {
      name: 'Prop 1',
      type: 'checking',
      startingBalance: 100_000,
    });
    const { body: acct2 } = await req('POST', '/accounts', {
      name: 'Prop 2',
      type: 'savings',
      startingBalance: 200_000,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.integer({ min: -10_000, max: 10_000 }).filter((a) => a !== 0),
          {
            minLength: 1,
            maxLength: 8,
          },
        ),
        async (amounts) => {
          db.delete(transactions).run();
          const ids: string[] = [];
          for (const amount of amounts) {
            const id = nanoid();
            db.insert(transactions)
              .values({ id, accountId: acct1.id, date: '2026-06-01', amount })
              .run();
            ratesChanged();
            ids.push(id);
          }

          const beforeRes = await req('GET', '/accounts');
          const sumBefore = (beforeRes.body as Array<{ id: string; balance: number }>)
            .filter((a) => a.id === acct1.id || a.id === acct2.id)
            .reduce((s, a) => s + a.balance, 0);

          const moveRes = await req('POST', '/transactions/move', {
            ids,
            targetAccountId: acct2.id,
          });
          expect(moveRes.status).toBe(200);
          expect(moveRes.body.moved).toHaveLength(amounts.length);

          const afterRes = await req('GET', '/accounts');
          const sumAfter = (afterRes.body as Array<{ id: string; balance: number }>)
            .filter((a) => a.id === acct1.id || a.id === acct2.id)
            .reduce((s, a) => s + a.balance, 0);

          expect(sumAfter).toBe(sumBefore);
        },
      ),
      { numRuns: 30 },
    );
  });

  it('validates empty/duplicate ids, handles >500 ids, and supports allowClosed for undo', async () => {
    const { body: openAcct } = await req('POST', '/accounts', {
      name: 'Open',
      type: 'checking',
      startingBalance: 0,
    });
    const { body: closedAcct } = await req('POST', '/accounts', {
      name: 'Closed Undo',
      type: 'checking',
      startingBalance: 0,
    });
    db.update(accounts).set({ closedAt: '2026-01-01' }).where(eq(accounts.id, closedAcct.id)).run();

    expect(
      (await req('POST', '/transactions/move', { ids: [], targetAccountId: openAcct.id })).status,
    ).toBe(400);

    const manyIds: string[] = [];
    for (let i = 0; i < 505; i++) {
      const id = nanoid();
      db.insert(transactions)
        .values({ id, accountId: closedAcct.id, date: '2026-07-01', amount: -100 })
        .run();
      ratesChanged();
      manyIds.push(id);
    }

    const moveOut = await req('POST', '/transactions/move', {
      ids: [...manyIds, manyIds[0], manyIds[1]],
      targetAccountId: openAcct.id,
    });
    expect(moveOut.status).toBe(200);
    expect(moveOut.body.moved).toHaveLength(505);

    expect(
      (await req('POST', '/transactions/move', { ids: manyIds, targetAccountId: closedAcct.id }))
        .status,
    ).toBe(400);

    const undoBack = await req('POST', '/transactions/move', {
      ids: manyIds,
      targetAccountId: closedAcct.id,
      allowClosed: true,
    });
    expect(undoBack.status).toBe(200);
    expect(undoBack.body.moved).toHaveLength(505);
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

    const toEur = await req('POST', '/transactions/move', {
      ids: [tx.id],
      targetAccountId: eurAcct.id,
    });
    expect(toEur.status).toBe(200);
    const inEur = db.select().from(transactions).where(eq(transactions.id, tx.id)).get()!;
    expect(inEur.mainAmount).toBe(-12_000);
    expect(inEur.mainAmountSource).toBe('rate');

    const backToUsd = await req('POST', '/transactions/move', {
      ids: [tx.id],
      targetAccountId: usdAcct.id,
    });
    expect(backToUsd.status).toBe(200);
    const inUsd = db.select().from(transactions).where(eq(transactions.id, tx.id)).get()!;
    expect(inUsd.mainAmount).toBeNull();
    expect(inUsd.mainAmountSource).toBeNull();
  });

  it('validates accountId changes on PUT /api/transactions/:id', async () => {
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
    db.insert(budgetSettings).values({ id: 'budget', currency: 'USD' }).run();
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
