import { Router, type Response } from 'express';
import { db } from '../db/index.js';
import { transactions, payees, accounts, categories, trades } from '../db/schema.js';
import { eq, and, or, like, gte, lte, sql, isNull, isNotNull, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  deleteTransactionRow,
  resolvePayee,
  setSplitParts,
} from '../services/transactionHelpers.js';
import { buildRuleContext, insertNewTransaction, loadRules } from '../services/ruleService.js';
import {
  TransferError,
  dismissPair,
  linkTransfer,
  listTransferSuggestions,
  newTransferRow,
  transferToAccount,
  unlinkTransfer,
} from '../services/transferService.js';
import { isoDate } from '../utils/validation.js';
import { isIncomeOrSpending } from '../services/balances.js';
import {
  accountCurrency,
  convertAmount,
  currencyContext,
  refreshMainAmounts,
} from '../services/mainAmountService.js';
import { isForeign } from '../utils/currencies.js';
import {
  heldSharesForSymbol,
  isInvestmentType,
  validateAccountSymbolPositions,
} from '../services/holdingsService.js';
import {
  formatQuantityScaled,
  normalizeQuantity,
  parseQuantityScaled,
  tradeCashValue,
} from '../utils/decimal.js';
import { tradeSchema, type TradeInput } from '../utils/tradeValidation.js';

export const transactionsRouter = Router();

const id = z.string().min(1).max(64);
// Amounts are integer cents; the cap keeps sums far inside Number.MAX_SAFE_INTEGER
const cents = z.number().int().min(-1e13).max(1e13);

// A transaction saved on a device while offline carries its own random id. Sending it again
// (the connection dropped before the answer arrived, or two tabs sent it) returns the saved one
// instead of creating a duplicate.
const clientId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

function computeTradeAmount(trade: TradeInput): number {
  const gross = tradeCashValue(trade.quantity, trade.price) ?? 0;
  return trade.tradeType === 'buy' ? -(gross + trade.fee) : gross - trade.fee;
}

const createSchema = z.object({
  id: clientId.optional(),
  accountId: id,
  date: isoDate,
  amount: cents,
  payeeId: id.nullable().optional(),
  payeeName: z.string().max(500).nullable().optional(),
  categoryId: id.nullable().optional(),
  notes: z.string().max(5_000).nullable().optional(),
  /** A balance correction (reconciliation, "Update value"), left out of income and spending */
  adjustment: z.boolean().optional(),
  trade: tradeSchema.optional(),
  splits: z
    .array(
      z.object({
        categoryId: id.nullable(),
        amount: cents,
        notes: z.string().max(5_000).nullable().optional(),
      }),
    )
    .max(100)
    .optional(),
});

const updateSchema = createSchema
  .omit({ id: true, splits: true, adjustment: true, trade: true })
  .extend({
    /**
     * What it cost in the budget's currency, typed in (from the card statement), for a
     * transaction in an account with another currency. Null goes back to the day's rate.
     */
    mainAmount: cents.nullable(),
    allowClosed: z.boolean().optional(),
  })
  .partial();

const transferSchema = z
  .object({
    id: clientId.optional(),
    fromAccountId: id,
    toAccountId: id,
    date: isoDate,
    amount: cents.positive(),
    /** What arrived, when the two accounts have different currencies (in the receiving one's) */
    toAmount: cents.positive().optional(),
    notes: z.string().max(5_000).nullable().optional(),
  })
  .refine((t) => t.fromAccountId !== t.toAccountId, 'Choose two different accounts');

// Imported files are untrusted: validate dates and cap sizes
const importRowSchema = z.object({
  date: isoDate,
  amount: cents,
  payeeName: z.string().max(500).nullable().optional(),
  notes: z.string().max(5_000).nullable().optional(),
  importedId: z.string().max(500),
  trade: tradeSchema.optional(),
});
const importRowsSchema = z.array(importRowSchema).max(100_000);

// GET /transactions — excludes split children; attaches children array to parents
/**
 * Transactions in any of these categories. The list shows split parents (their parts are
 * nested under them), so a split with a part in one of them counts too.
 */
function inCategories(ids: string[]) {
  const parentsWithPart = db
    .select({ id: transactions.parentTransactionId })
    .from(transactions)
    .where(inArray(transactions.categoryId, ids));
  return or(inArray(transactions.categoryId, ids), inArray(transactions.id, parentsWithPart))!;
}

transactionsRouter.get('/', (req, res) => {
  const {
    account_id,
    month,
    from,
    to,
    category_id,
    category_ids,
    category_group_id,
    uncategorized,
    search,
    reconciled,
  } = req.query as Record<string, string>;

  let query = db.select().from(transactions).$dynamic();

  const conditions: ReturnType<typeof eq>[] = [isNull(transactions.parentTransactionId)];
  if (account_id) conditions.push(eq(transactions.accountId, account_id));
  if (month) {
    conditions.push(gte(transactions.date, `${month}-01`));
    conditions.push(lte(transactions.date, `${month}-31`));
  }
  if (from) conditions.push(gte(transactions.date, from));
  if (to) conditions.push(lte(transactions.date, to));
  if (uncategorized === '1') {
    const parentsWithUncategorizedPart = db
      .select({ id: transactions.parentTransactionId })
      .from(transactions)
      .where(and(isNull(transactions.categoryId), isNotNull(transactions.parentTransactionId)));
    conditions.push(
      or(
        and(isNull(transactions.categoryId), eq(transactions.isParent, 0)),
        inArray(transactions.id, parentsWithUncategorizedPart),
      )!,
    );
    conditions.push(isNull(transactions.transferTransactionId));
    conditions.push(isIncomeOrSpending);
  }
  if (category_ids) {
    const ids = category_ids.split(',').filter(Boolean);
    if (ids.length) conditions.push(inCategories(ids));
  } else if (category_id) {
    conditions.push(inCategories([category_id]));
  }
  if (category_group_id) {
    const catIds = db
      .select({ id: categories.id })
      .from(categories)
      .where(eq(categories.groupId, category_group_id))
      .all()
      .map((r) => r.id);
    if (catIds.length) conditions.push(inCategories(catIds));
  }
  if (search) conditions.push(like(transactions.payeeName, `%${search}%`));
  if (reconciled === '0' || reconciled === '1')
    conditions.push(eq(transactions.reconciled, Number(reconciled)));

  query = query.where(and(...conditions));

  // No limit unless asked for: the register, reconcile and category views need every match
  // (a hidden cap cut off older transactions and broke the reconciled balance)
  const page = z
    .object({
      limit: z.coerce.number().int().min(1).max(1000).optional(),
      offset: z.coerce.number().int().min(0).default(0),
    })
    .safeParse({ limit: req.query.limit, offset: req.query.offset });
  if (!page.success) return res.status(400).json({ error: page.error.flatten() });
  const { limit, offset } = page.data;

  const rows = query
    .orderBy(sql`${transactions.date} desc`)
    // SQLite reads a negative LIMIT as "no limit"
    .limit(limit ?? -1)
    .offset(offset)
    .all();

  const parentIds = rows.filter((r) => r.isParent === 1).map((r) => r.id);
  const childrenMap = new Map<string, typeof rows>();
  if (parentIds.length) {
    const children = db
      .select()
      .from(transactions)
      .where(inArray(transactions.parentTransactionId, parentIds))
      .all();
    for (const child of children) {
      const pid = child.parentTransactionId!;
      if (!childrenMap.has(pid)) childrenMap.set(pid, []);
      childrenMap.get(pid)!.push(child);
    }
  }

  const txIds = rows.map((r) => r.id);
  const tradesMap = new Map<string, typeof trades.$inferSelect>();
  for (let i = 0; i < txIds.length; i += 500) {
    const chunk = txIds.slice(i, i + 500);
    const tradeRows = db.select().from(trades).where(inArray(trades.transactionId, chunk)).all();
    for (const t of tradeRows) tradesMap.set(t.transactionId, t);
  }

  const result = rows.map((r) => ({
    ...r,
    ...(r.isParent === 1 ? { children: childrenMap.get(r.id) ?? [] } : {}),
    ...(tradesMap.has(r.id) ? { trade: tradesMap.get(r.id)! } : {}),
  }));

  res.json(result);
});

/** A transaction created earlier with this id, shaped like the create response (null if none) */
function alreadyCreated(txId: string) {
  const row = db.select().from(transactions).where(eq(transactions.id, txId)).get();
  if (!row) return null;
  if (row.transferTransactionId) {
    const other = db
      .select()
      .from(transactions)
      .where(eq(transactions.id, row.transferTransactionId))
      .get();
    return other ? [row, other] : [row];
  }
  const children = db
    .select()
    .from(transactions)
    .where(eq(transactions.parentTransactionId, txId))
    .all();
  const trade = db.select().from(trades).where(eq(trades.transactionId, txId)).get();
  return {
    ...row,
    ...(children.length ? { children } : {}),
    ...(trade ? { trade } : {}),
  };
}

function nextTradeBaseMs(accountId: string): number {
  const row = db
    .select({ maxCreatedAt: sql<string | null>`max(${transactions.createdAt})` })
    .from(transactions)
    .where(eq(transactions.accountId, accountId))
    .get();
  const parsed = row?.maxCreatedAt ? Date.parse(row.maxCreatedAt) : NaN;
  const minNext = Number.isFinite(parsed) ? parsed + 1 : 0;
  return Math.max(Date.now(), minNext);
}

// POST /transactions — supports optional splits array
transactionsRouter.post('/', (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { id: txId, payeeName, payeeId, splits, adjustment, trade, ...rest } = parsed.data;
  const existing = txId && alreadyCreated(txId);
  if (existing) return res.status(200).json(existing);

  if (trade) {
    if (splits?.length || adjustment) {
      return res.status(400).json({ error: 'Trades cannot be splits or balance adjustments' });
    }
    const acct = db.select().from(accounts).where(eq(accounts.id, rest.accountId)).get();
    if (!acct) return res.status(404).json({ error: 'Account not found' });
    if (!isInvestmentType(acct.type)) {
      return res.status(400).json({ error: 'Trades are only allowed on investment accounts' });
    }
    const normalizedQty = normalizeQuantity(trade.quantity)!;
    const expectedAmount = computeTradeAmount(trade);
    const finalAmount = rest.amount !== 0 ? rest.amount : expectedAmount;
    if (trade.tradeType === 'buy' && finalAmount > 0) {
      return res.status(400).json({ error: 'Buy trades must have a negative or zero cash impact' });
    }
    const tradeCreatedAt = new Date(nextTradeBaseMs(rest.accountId)).toISOString();
    if (trade.tradeType === 'sell') {
      const held = heldSharesForSymbol(rest.accountId, trade.symbol, rest.date);
      const sellQty = parseQuantityScaled(normalizedQty)!;
      if (sellQty > held) {
        return res.status(400).json({
          error: `Cannot sell ${normalizedQty} shares of ${trade.symbol}: only ${formatQuantityScaled(held)} held`,
        });
      }
      const timelineErr = validateAccountSymbolPositions(rest.accountId, trade.symbol, {
        extraTrades: [
          {
            transactionId: '__new__',
            date: rest.date,
            createdAt: tradeCreatedAt,
            tradeType: 'sell',
            quantity: normalizedQty,
          },
        ],
      });
      if (timelineErr) return res.status(400).json({ error: timelineErr });
      if (finalAmount < 0) {
        return res
          .status(400)
          .json({ error: 'Sell trades must have a positive or zero cash impact' });
      }
    }
    const tradeLabel = trade.symbol;
    const { transaction } = db.transaction(() => {
      const inserted = insertNewTransaction(
        {
          accountId: rest.accountId,
          date: rest.date,
          amount: finalAmount,
          payeeId: payeeId ?? null,
          payeeName: payeeName ?? tradeLabel,
          importedPayee: null,
          notes: rest.notes ?? null,
          categoryId: null,
          importedId: null,
          id: txId,
          createdAt: tradeCreatedAt,
        },
        undefined,
      );
      const tradeRow = {
        id: nanoid(),
        transactionId: inserted.transaction.id,
        tradeType: trade.tradeType,
        symbol: trade.symbol,
        assetType: trade.assetType ?? null,
        quantity: normalizedQty,
        price: trade.price,
        fee: trade.fee,
        createdAt: tradeCreatedAt,
      };
      db.insert(trades).values(tradeRow).run();
      return { transaction: { ...inserted.transaction, trade: tradeRow } };
    });
    return res.status(201).json(transaction);
  }

  if (splits && splits.length > 0) {
    const payee = resolvePayee(payeeName, payeeId);
    const finalPayeeId = payee.payeeId;
    const splitSum = splits.reduce((sum, s) => sum + s.amount, 0);
    if (splitSum !== rest.amount) {
      return res.status(400).json({ error: 'Split amounts must equal transaction total' });
    }

    const parentId = txId ?? nanoid();
    const parent = {
      id: parentId,
      ...rest,
      categoryId: null,
      payeeId: finalPayeeId,
      payeeName: payee.payeeName,
      reconciled: 0,
      isParent: 1,
      transferTransactionId: null,
      parentTransactionId: null,
      importedId: null,
      createdAt: new Date().toISOString(),
    };
    const childRows = splits.map((s) => ({
      id: nanoid(),
      accountId: rest.accountId,
      date: rest.date,
      amount: s.amount,
      payeeId: finalPayeeId,
      payeeName: payee.payeeName,
      categoryId: s.categoryId,
      notes: s.notes ?? null,
      reconciled: 0,
      isParent: 0,
      transferTransactionId: null,
      parentTransactionId: parentId,
      importedId: null,
      createdAt: new Date().toISOString(),
    }));
    db.transaction((tx) => {
      tx.insert(transactions).values(parent).run();
      for (const child of childRows) tx.insert(transactions).values(child).run();
    });
    refreshMainAmounts([parentId]);

    return res.status(201).json(alreadyCreated(parentId));
  }

  // Rules run on manual entries too, but never replace a category or notes the user entered
  const name =
    payeeName ??
    (payeeId ? (db.select().from(payees).where(eq(payees.id, payeeId)).get()?.name ?? null) : null);
  const { transaction, children } = insertNewTransaction(
    {
      accountId: rest.accountId,
      date: rest.date,
      amount: rest.amount,
      payeeId: payeeId ?? null,
      payeeName: name,
      importedPayee: null,
      notes: rest.notes ?? null,
      categoryId: rest.categoryId ?? null,
      importedId: null,
      id: txId,
      isAdjustment: adjustment,
    },
    { keepUserCategory: true, keepUserNotes: true },
  );
  res.status(201).json(children.length ? { ...transaction, children } : transaction);
});

// POST /transactions/transfer — creates linked pair in two accounts
transactionsRouter.post('/transfer', (req, res) => {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { id: txId, fromAccountId, toAccountId, date, amount, toAmount, notes } = parsed.data;
  const existing = txId && alreadyCreated(txId);
  if (existing) return res.status(200).json(existing);
  const fromAcct = db.select().from(accounts).where(eq(accounts.id, fromAccountId)).get();
  const toAcct = db.select().from(accounts).where(eq(accounts.id, toAccountId)).get();
  if (!fromAcct || !toAcct) return res.status(404).json({ error: 'Account not found' });
  // Between currencies: what left and what arrived (at the day's rate when it isn't given);
  // within one currency, one amount
  const ctx = currencyContext();
  const fromCurrency = accountCurrency(fromAccountId, ctx);
  const toCurrency = accountCurrency(toAccountId, ctx);
  const crossCurrency = fromCurrency !== toCurrency;
  if (!crossCurrency && toAmount !== undefined && toAmount !== amount) {
    return res.status(400).json({ error: 'Both accounts have the same currency: use one amount' });
  }
  const arrived = crossCurrency
    ? (toAmount ?? convertAmount(amount, fromCurrency, toCurrency, date, ctx))
    : amount;
  if (arrived === null || arrived <= 0) {
    return res.status(422).json({ error: `Enter the amount that arrived in ${toCurrency}` });
  }

  const fromId = txId ?? nanoid();
  const toId = nanoid();
  const shared = { date, notes: notes ?? null };
  const fromTx = newTransferRow({
    ...shared,
    id: fromId,
    accountId: fromAccountId,
    amount: -amount,
    otherAccountName: toAcct.name,
    otherId: toId,
  });
  const toTx = newTransferRow({
    ...shared,
    id: toId,
    accountId: toAccountId,
    amount: arrived,
    otherAccountName: fromAcct.name,
    otherId: fromId,
  });

  db.transaction((tx) => {
    tx.insert(transactions).values(fromTx).run();
    tx.insert(transactions).values(toTx).run();
  });
  refreshMainAmounts([fromId]);
  res.status(201).json(alreadyCreated(fromId));
});

// Existing transactions as transfers: suggestions (an outflow and the same amount arriving
// in another account within a few days), linking two, "Transfer: account" on one, and
// "Not a transfer". The logic is in services/transferService.ts.
const pairSchema = z.object({ transactionId: id, otherTransactionId: id });

/** Runs a transfer change, answering its TransferError as a JSON error */
function transferAction(res: Response, action: () => unknown) {
  try {
    res.json(action());
  } catch (err) {
    if (!(err instanceof TransferError)) throw err;
    res.status(err.status).json({ error: err.message });
  }
}

// GET /transactions/transfers/suggestions?account_id=
transactionsRouter.get('/transfers/suggestions', (req, res) => {
  const accountId = z.string().max(64).optional().safeParse(req.query.account_id);
  if (!accountId.success) return res.status(400).json({ error: accountId.error.flatten() });
  res.json(listTransferSuggestions(accountId.data || undefined));
});

// POST /transactions/transfers/link — two existing transactions become one transfer
transactionsRouter.post('/transfers/link', (req, res) => {
  const parsed = pairSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  transferAction(res, () =>
    linkTransfer(parsed.data.transactionId, parsed.data.otherTransactionId),
  );
});

// POST /transactions/transfers/dismiss — never suggest this pair again
transactionsRouter.post('/transfers/dismiss', (req, res) => {
  const parsed = pairSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  transferAction(res, () => {
    dismissPair(parsed.data.transactionId, parsed.data.otherTransactionId);
    return { ok: true };
  });
});

// POST /transactions/:id/transfer — "Transfer: account" on an existing transaction
transactionsRouter.post('/:id/transfer', (req, res) => {
  const parsed = z
    .object({ accountId: id, otherAmount: cents.positive().optional() })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  transferAction(res, () =>
    transferToAccount(req.params.id, parsed.data.accountId, {
      otherAmount: parsed.data.otherAmount,
    }),
  );
});

// PUT /transactions/:id/splits — split an existing transaction (an import), change its
// parts, or with no parts make it one uncategorized transaction again
const splitPartsSchema = z.object({
  splits: z
    .array(
      z.object({
        categoryId: id.nullable(),
        amount: cents.refine((a) => a !== 0, 'A part needs an amount'),
        notes: z.string().max(5_000).nullable().optional(),
      }),
    )
    .max(100)
    .refine((parts) => parts.length !== 1, 'A split needs at least two parts'),
});

transactionsRouter.put('/:id/splits', (req, res) => {
  const parsed = splitPartsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { splits } = parsed.data;

  const existing = db.select().from(transactions).where(eq(transactions.id, req.params.id)).get();
  if (!existing) return res.status(404).json({ error: 'Not found' });
  if (existing.reconciled === 1)
    return res.status(403).json({ error: 'Cannot modify a reconciled transaction' });
  if (existing.parentTransactionId)
    return res.status(400).json({ error: 'Split the whole transaction instead of a part' });
  if (existing.transferTransactionId)
    return res.status(400).json({ error: "A transfer can't be split" });
  if (existing.isAdjustment === 1)
    return res.status(400).json({ error: "A balance correction can't be split" });
  const childIds = db
    .select({ id: transactions.id })
    .from(transactions)
    .where(eq(transactions.parentTransactionId, existing.id))
    .all()
    .map((c) => c.id);
  if (
    db
      .select({ id: trades.id })
      .from(trades)
      .where(inArray(trades.transactionId, [existing.id, ...childIds]))
      .get()
  ) {
    return res.status(400).json({ error: "A trade transaction can't be split" });
  }
  if (splits.length && splits.reduce((sum, s) => sum + s.amount, 0) !== existing.amount)
    return res.status(400).json({ error: 'Split amounts must equal transaction total' });
  if (
    splits.length &&
    (existing.amount === 0 ||
      splits.some((s) => Math.sign(s.amount) !== Math.sign(existing.amount)))
  )
    return res
      .status(400)
      .json({ error: 'Split parts must have the same sign as the transaction' });
  const categoryIds = [...new Set(splits.flatMap((s) => (s.categoryId ? [s.categoryId] : [])))];
  if (
    categoryIds.length &&
    db
      .select({ id: categories.id })
      .from(categories)
      .where(inArray(categories.id, categoryIds))
      .all().length !== categoryIds.length
  ) {
    return res.status(400).json({ error: 'Category not found' });
  }

  setSplitParts(existing, splits);
  res.json(alreadyCreated(existing.id));
});

// POST /transactions/:id/unlink-transfer — "Not a transfer"
transactionsRouter.post('/:id/unlink-transfer', (req, res) => {
  // Undo sends `dismiss: false`, so the pair is suggested again
  const parsed = z.object({ dismiss: z.boolean().optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  transferAction(res, () => unlinkTransfer(req.params.id, parsed.data));
});

// POST /transactions/import/preview — check for duplicates before importing
transactionsRouter.post('/import/preview', (req, res) => {
  const parsed = z
    .object({ accountId: z.string().max(64), rows: importRowsSchema })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { accountId, rows } = parsed.data;
  const acct = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
  if (!acct) {
    return res.status(404).json({ error: 'Account not found' });
  }
  if (rows.some((r) => r.trade) && !isInvestmentType(acct.type)) {
    return res.status(400).json({ error: 'Trades can only be imported into investment accounts' });
  }
  const importedIds = rows.map((r) => r.importedId);
  const existingSet = new Set<string | null>();

  for (let i = 0; i < importedIds.length; i += 500) {
    const chunk = importedIds.slice(i, i + 500);
    const existing = db
      .select({ importedId: transactions.importedId })
      .from(transactions)
      .where(and(eq(transactions.accountId, accountId), inArray(transactions.importedId, chunk)))
      .all();
    for (const e of existing) existingSet.add(e.importedId);
  }

  res.json(rows.map((row) => ({ ...row, isDuplicate: existingSet.has(row.importedId) })));
});

// POST /transactions/import/confirm — insert non-duplicate rows
transactionsRouter.post('/import/confirm', (req, res) => {
  const parsed = z
    .object({ accountId: z.string().max(64), rows: importRowsSchema })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { accountId, rows } = parsed.data;
  const acct = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
  if (!acct) {
    return res.status(404).json({ error: 'Account not found' });
  }
  if (rows.some((r) => r.trade) && !isInvestmentType(acct.type)) {
    return res.status(400).json({ error: 'Trades can only be imported into investment accounts' });
  }
  // Validate trade rows (cash sign & chronological overselling) before inserting
  const pendingTradesBySymbol = new Map<
    string,
    Array<{
      transactionId: string;
      date: string;
      createdAt: string;
      tradeType: 'buy' | 'sell';
      quantity: string;
    }>
  >();
  const seenImportedIds = new Set<string>();
  const tradeCreatedAtByIndex = new Map<number, string>();
  let nextMs = nextTradeBaseMs(accountId);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (seenImportedIds.has(row.importedId)) continue;
    seenImportedIds.add(row.importedId);
    if (!row.trade) continue;
    if (row.trade.tradeType === 'buy' && row.amount > 0) {
      return res.status(400).json({ error: 'Buy trades must have a negative or zero cash impact' });
    }
    if (row.trade.tradeType === 'sell' && row.amount < 0) {
      return res
        .status(400)
        .json({ error: 'Sell trades must have a positive or zero cash impact' });
    }
    const dup = db
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(eq(transactions.accountId, accountId), eq(transactions.importedId, row.importedId)),
      )
      .get();
    if (dup) continue;
    const createdAt = new Date(nextMs++).toISOString();
    tradeCreatedAtByIndex.set(i, createdAt);
    const list = pendingTradesBySymbol.get(row.trade.symbol) ?? [];
    list.push({
      transactionId: `__import_${i}`,
      date: row.date,
      createdAt,
      tradeType: row.trade.tradeType,
      quantity: normalizeQuantity(row.trade.quantity)!,
    });
    pendingTradesBySymbol.set(row.trade.symbol, list);
  }
  for (const [symbol, extraTrades] of pendingTradesBySymbol) {
    const err = validateAccountSymbolPositions(accountId, symbol, { extraTrades });
    if (err) return res.status(400).json({ error: err });
  }

  let imported = 0;
  const ruleOpts = { rules: loadRules(), ctx: buildRuleContext(), currencies: currencyContext() };

  // One transaction: all rows or none, and far faster than a commit per row
  db.transaction(() => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const dup = db
        .select()
        .from(transactions)
        .where(
          and(eq(transactions.accountId, accountId), eq(transactions.importedId, row.importedId)),
        )
        .get();
      if (dup) continue;

      const defaultPayee = row.trade ? row.trade.symbol : null;
      const tradeCreatedAt = tradeCreatedAtByIndex.get(i);
      const inserted = insertNewTransaction(
        {
          accountId,
          date: row.date,
          amount: row.amount,
          payeeId: null,
          payeeName: row.payeeName || defaultPayee,
          importedPayee: row.payeeName || defaultPayee,
          notes: row.notes ?? null,
          categoryId: null,
          importedId: row.importedId,
          ...(tradeCreatedAt ? { createdAt: tradeCreatedAt } : {}),
        },
        row.trade ? undefined : ruleOpts,
      );
      if (row.trade) {
        db.insert(trades)
          .values({
            id: nanoid(),
            transactionId: inserted.transaction.id,
            tradeType: row.trade.tradeType,
            symbol: row.trade.symbol,
            assetType: row.trade.assetType ?? null,
            quantity: normalizeQuantity(row.trade.quantity)!,
            price: row.trade.price,
            fee: row.trade.fee,
            createdAt: tradeCreatedAt ?? new Date().toISOString(),
          })
          .run();
      }
      imported++;
    }
  });

  res.json({ imported, skipped: rows.length - imported });
});

// PUT /transactions/:id
// A split's parts and a transfer's other side are separate rows: keep them in step with
// the row being edited, so budgets and both accounts agree on dates and amounts.
transactionsRouter.put('/:id', (req, res) => {
  if (
    req.body &&
    typeof req.body === 'object' &&
    'trade' in req.body &&
    req.body.trade !== undefined
  ) {
    return res
      .status(400)
      .json({ error: 'Use PUT /api/investments/transactions/:id/trade to update trade details' });
  }
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const existing = db.select().from(transactions).where(eq(transactions.id, req.params.id)).get();
  if (!existing) return res.status(404).json({ error: 'Not found' });
  if (existing.reconciled === 1)
    return res.status(403).json({ error: 'Cannot modify a reconciled transaction' });

  const data = parsed.data;
  const changes = (key: keyof typeof data & keyof typeof existing) =>
    data[key] !== undefined && data[key] !== existing[key];
  if (
    existing.parentTransactionId &&
    (changes('accountId') || changes('date') || changes('amount'))
  ) {
    return res
      .status(400)
      .json({ error: "Change the split transaction's account, date or amount instead of a part" });
  }
  if (existing.isParent === 1 && (changes('amount') || data.categoryId)) {
    return res.status(400).json({ error: 'Edit the parts of a split transaction instead' });
  }
  if (existing.isParent === 1 && changes('accountId')) {
    const reconciledPart = db
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(eq(transactions.parentTransactionId, existing.id), eq(transactions.reconciled, 1)))
      .get();
    if (reconciledPart) {
      return res.status(403).json({ error: 'Cannot move a split with reconciled parts' });
    }
  }
  if (existing.transferTransactionId && (changes('accountId') || data.categoryId)) {
    return res.status(400).json({ error: 'Transfers have no category and stay in their accounts' });
  }
  const ctx = currencyContext();
  const accountId = data.accountId ?? existing.accountId;
  if (data.accountId !== undefined && !ctx.currencies.has(data.accountId)) {
    return res.status(404).json({ error: 'Account not found' });
  }
  if (changes('accountId') && !data.allowClosed) {
    const targetAcct = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
    if (targetAcct?.closedAt) {
      return res.status(400).json({ error: 'Cannot move transactions to a closed account' });
    }
  }
  const existingTrade = db.select().from(trades).where(eq(trades.transactionId, existing.id)).get();
  if (existingTrade) {
    if (changes('accountId')) {
      const targetAcct = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
      if (!targetAcct || !isInvestmentType(targetAcct.type)) {
        return res.status(400).json({ error: 'Trades are only allowed in investment accounts' });
      }
    }
    if (data.categoryId !== undefined && data.categoryId !== null) {
      return res.status(400).json({ error: 'Trade transactions cannot have a category' });
    }
    const nextAmount = data.amount ?? existing.amount;
    if (existingTrade.tradeType === 'buy' && nextAmount > 0) {
      return res.status(400).json({ error: 'Buy trades must have a negative or zero cash impact' });
    }
    if (existingTrade.tradeType === 'sell' && nextAmount < 0) {
      return res
        .status(400)
        .json({ error: 'Sell trades must have a positive or zero cash impact' });
    }
    if (changes('date') || changes('accountId')) {
      if (changes('accountId') && existingTrade.tradeType === 'buy') {
        const srcErr = validateAccountSymbolPositions(existing.accountId, existingTrade.symbol, {
          excludeTxId: existing.id,
        });
        if (srcErr) return res.status(400).json({ error: srcErr });
      }
      const targetErr = validateAccountSymbolPositions(accountId, existingTrade.symbol, {
        overrideTx: {
          transactionId: existing.id,
          date: data.date ?? existing.date,
          createdAt: existing.createdAt,
          tradeType: existingTrade.tradeType as 'buy' | 'sell',
          quantity: existingTrade.quantity,
        },
      });
      if (targetErr) return res.status(400).json({ error: targetErr });
    }
  }
  if (
    data.mainAmount !== undefined &&
    (existing.parentTransactionId || !isForeign(ctx.currencies.get(accountId), ctx.budget))
  ) {
    return res.status(400).json({
      error: existing.parentTransactionId
        ? 'Change the value of the whole split transaction instead of a part'
        : "This account is in the budget's currency: its amount is already the value",
    });
  }
  const other = existing.transferTransactionId
    ? db
        .select()
        .from(transactions)
        .where(eq(transactions.id, existing.transferTransactionId))
        .get()
    : undefined;
  // A transfer between two currencies keeps each side's own amount: what left isn't what arrived
  const crossCurrency =
    !!other && accountCurrency(existing.accountId, ctx) !== accountCurrency(other.accountId, ctx);
  const { mainAmount, allowClosed: _allowClosed, ...fields } = data;

  db.transaction((tx) => {
    if (Object.keys(fields).length) {
      tx.update(transactions).set(fields).where(eq(transactions.id, existing.id)).run();
    }
    if (mainAmount !== undefined) {
      tx.update(transactions)
        .set(
          mainAmount === null
            ? { mainAmountSource: null }
            : { mainAmount, mainAmountSource: 'manual' },
        )
        .where(eq(transactions.id, existing.id))
        .run();
    }
    if (existing.isParent === 1) {
      const shared = {
        accountId: data.accountId,
        date: data.date,
        payeeId: data.payeeId,
        payeeName: data.payeeName,
      };
      if (Object.values(shared).some((v) => v !== undefined)) {
        tx.update(transactions)
          .set(shared)
          .where(eq(transactions.parentTransactionId, existing.id))
          .run();
      }
    }
    const otherAmount = data.amount === undefined || crossCurrency ? undefined : -data.amount;
    if (existing.transferTransactionId && (data.date !== undefined || otherAmount !== undefined)) {
      tx.update(transactions)
        .set({ date: data.date, amount: otherAmount })
        .where(eq(transactions.id, existing.transferTransactionId))
        .run();
    }
  });
  // A typed-in value stays unless what it was for changed (another amount, day or account)
  const moved = changes('amount') || changes('date') || changes('accountId');
  refreshMainAmounts([existing.id], { keepManual: mainAmount !== undefined || !moved });
  const updated = db.select().from(transactions).where(eq(transactions.id, req.params.id)).get();
  res.json(updated ? { ...updated, ...(existingTrade ? { trade: existingTrade } : {}) } : updated);
});

// DELETE /transactions/:id — handles transfer unlinking and split cascade
transactionsRouter.delete('/:id', (req, res) => {
  const existing = db.select().from(transactions).where(eq(transactions.id, req.params.id)).get();
  if (!existing) return res.status(404).json({ error: 'Not found' });
  if (existing.reconciled === 1)
    return res.status(403).json({ error: 'Cannot modify a reconciled transaction' });

  const existingTrade = db.select().from(trades).where(eq(trades.transactionId, existing.id)).get();
  if (existingTrade && existingTrade.tradeType === 'buy') {
    const err = validateAccountSymbolPositions(existing.accountId, existingTrade.symbol, {
      excludeTxId: existing.id,
    });
    if (err) return res.status(400).json({ error: err });
  }

  deleteTransactionRow(existing);
  res.status(204).send();
});
