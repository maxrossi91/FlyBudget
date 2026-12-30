import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Receipt, SearchX, Upload, Link2, ArrowRightLeft, X } from 'lucide-react';
import { useTransactions, useMoveTransactions } from '../../hooks/useTransactions';
import { useCanSave } from '../../hooks/useConnection';
import { useCategories } from '../../hooks/useCategories';
import { usePayees } from '../../hooks/usePayees';
import { useAccounts } from '../../hooks/useAccounts';
import { TransactionFilters, DEFAULT_FILTERS, filtersToParams } from './TransactionFilters';
import { TransactionFormRow } from './TransactionFormRow';
import { TransactionRow } from './TransactionRow';
import { TransactionCard } from './TransactionCard';
import { WaitingTransactions } from './WaitingTransactions';
import { TransferSuggestions } from './TransferSuggestions';
import { Modal } from '../ui/Modal';
import { useIsPhone } from '../../hooks/useIsPhone';
import { TransactionDetailPanel } from './TransactionDetailPanel';
import { ImportModal } from './ImportModal';
import { Button, ButtonLink } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { useOpenFromLink } from '../../hooks/useOpenFromLink';
import { docsUrl } from '../../utils/project';
import { useAddTransaction } from '../../hooks/useOffline';
import { formatCurrency } from '../../utils/currency';
import { transactionValue } from '../../utils/accountMoney';
import { formatMoney } from '../../utils/currency';
import { useAccountCurrency, useBudgetCurrency } from '../../hooks/useCurrency';
import type { FilterState } from './TransactionFilters';
import type { CategoryGroup } from '../../types';
import type { CreateTransactionData } from '../../api/transactions';
import { formatDay, formatDayLong } from '../../utils/dates';
import { toggleSelection } from '../../utils/selection';

/** Rows drawn at a time: every match is loaded, but drawing thousands at once is slow */
const ROWS_PER_PAGE = 300;

interface Props {
  accountId?: string;
  categoryId?: string;
  categoryIds?: string[];
  categoryGroupId?: string;
  uncategorized?: boolean;
  from?: string;
  to?: string;
  month?: string;
  onClearMonth?: () => void;
  overlayDetail?: boolean;
  /** All Transactions: opens the add-transaction dialog from the empty state */
  onAddTransaction?: () => void;
}

export function TransactionTable({
  accountId,
  categoryId,
  categoryIds,
  categoryGroupId,
  uncategorized,
  from,
  to,
  month,
  onClearMonth,
  overlayDetail,
  onAddTransaction,
}: Props) {
  const [filters, setFilters] = useState<FilterState>(() => ({
    ...DEFAULT_FILTERS,
    datePreset:
      categoryId || categoryIds?.length || categoryGroupId ? 'all' : DEFAULT_FILTERS.datePreset,
  }));
  const [showAdd, setShowAdd] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);

  const showAccountCol = !accountId;

  const params = useMemo(() => {
    const base = filtersToParams(filters, accountId);
    if (categoryIds?.length) base.categoryIds = categoryIds;
    else if (categoryId && !base.categoryId) base.categoryId = categoryId;
    if (categoryGroupId) base.categoryGroupId = categoryGroupId;
    if (uncategorized) {
      delete base.categoryId;
      delete base.categoryIds;
      base.uncategorized = true;
    }
    if (from) base.from = from;
    if (to) base.to = to;
    if (month) {
      delete base.from;
      delete base.to;
      base.month = month;
    }
    return base;
  }, [
    filters,
    accountId,
    categoryId,
    categoryIds,
    categoryGroupId,
    uncategorized,
    from,
    to,
    month,
  ]);
  const { data: transactions = [], isLoading } = useTransactions(params);
  // Whether there are any transactions at all here, to tell "nothing yet" from "filtered out"
  const scoped = Boolean(
    categoryId || categoryIds?.length || categoryGroupId || uncategorized || month || from || to,
  );
  const { data: anyTransactions = [] } = useTransactions(
    accountId ? { accountId, limit: 1 } : { limit: 1 },
  );
  const isFirstRun = !scoped && anyTransactions.length === 0;
  const filtersChanged =
    filters.search !== DEFAULT_FILTERS.search || filters.categoryId !== DEFAULT_FILTERS.categoryId;
  const { data: groups = [] } = useCategories();
  const { data: payees = [] } = usePayees();
  const { data: accounts = [] } = useAccounts();

  const newTx = useAddTransaction();
  const startAdd = () => {
    setShowAdd(true);
    setDetailId(null);
  };
  useOpenFromLink('import', () => accountId && setShowImport(true));
  useOpenFromLink('add', () => accountId && startAdd());
  // Phones: cards instead of rows, the entry form in a sheet, and details full screen
  const isPhone = useIsPhone();
  const overlay = overlayDetail || isPhone;

  const categoryMap = useMemo(() => {
    const map = new Map<string, { name: string; icon: string | null }>();
    for (const g of groups as CategoryGroup[]) {
      for (const c of g.categories) map.set(c.id, { name: c.name, icon: c.icon });
    }
    return map;
  }, [groups]);

  // Offered as "Transfer: name" when categorizing a transaction
  const transferAccounts = useMemo(() => accounts.filter((a) => !a.closedAt), [accounts]);

  const accountInfoMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, { name: a.name, type: a.type, logo: a.logo }])),
    [accounts],
  );

  const selectedTx = useMemo(
    () => (detailId ? (transactions.find((tx) => tx.id === detailId) ?? null) : null),
    [detailId, transactions],
  );

  const [panelMounted, setPanelMounted] = useState(false);
  const [panelVisible, setPanelVisible] = useState(false);
  const panelTxRef = useRef<typeof selectedTx>(null);

  if (selectedTx) panelTxRef.current = selectedTx;
  const panelTx = selectedTx ?? panelTxRef.current;

  const hasSelectedTx = !!selectedTx;
  useEffect(() => {
    if (hasSelectedTx) {
      setPanelMounted(true);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setPanelVisible(true));
      });
    } else {
      setPanelVisible(false);
    }
  }, [hasSelectedTx]);

  const handlePanelTransitionEnd = useCallback(() => {
    if (!panelVisible) {
      setPanelMounted(false);
      panelTxRef.current = null;
    }
  }, [panelVisible]);

  // Day totals: one account's register adds its own amounts (in its currency); all accounts
  // together add their values in the budget's currency
  const ownCurrency = useAccountCurrency()(accountId);
  const budgetCurrency = useBudgetCurrency();
  const dayAmount = (t: (typeof transactions)[number]) =>
    accountId ? t.amount : transactionValue(t);
  const groupedByDate = useMemo(() => {
    const result: Array<{ date: string; txs: typeof transactions; total: number }> = [];
    let currentDate = '';
    let currentTxs: typeof transactions = [];

    for (const tx of transactions) {
      if (tx.date !== currentDate) {
        if (currentTxs.length > 0) {
          result.push({
            date: currentDate,
            txs: currentTxs,
            total: currentTxs.reduce((sum, t) => sum + Math.abs(dayAmount(t)), 0),
          });
        }
        currentDate = tx.date;
        currentTxs = [tx];
      } else {
        currentTxs.push(tx);
      }
    }

    if (currentTxs.length > 0) {
      result.push({
        date: currentDate,
        txs: currentTxs,
        total: currentTxs.reduce((sum, t) => sum + Math.abs(dayAmount(t)), 0),
      });
    }

    return result;
  }, [transactions, accountId]);

  // How many rows to draw, back to one page whenever the filters change
  const [shown, setShown] = useState({ params, rows: ROWS_PER_PAGE });
  const shownRows = shown.params === params ? shown.rows : ROWS_PER_PAGE;
  // Whole days only, so a day's total always matches the rows under it
  const visibleGroups = useMemo(() => {
    const result: typeof groupedByDate = [];
    let rows = 0;
    for (const group of groupedByDate) {
      if (rows >= shownRows) break;
      result.push(group);
      rows += group.txs.length;
    }
    return result;
  }, [groupedByDate, shownRows]);

  const orderedIds = useMemo(
    () => visibleGroups.flatMap((g) => g.txs.map((t) => t.id)),
    [visibleGroups],
  );
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [targetAccountId, setTargetAccountId] = useState('');
  const [moveNotice, setMoveNotice] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const moveTxs = useMoveTransactions();
  const canSave = useCanSave();

  const openAccounts = useMemo(
    () => accounts.filter((a) => !a.closedAt && a.id !== accountId),
    [accounts, accountId],
  );

  useEffect(() => {
    setCheckedIds(new Set());
    setAnchorId(null);
    setMoveNotice(null);
  }, [params]);

  useEffect(() => {
    const visibleSet = new Set(transactions.map((t) => t.id));
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleSet.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    if (detailId && !visibleSet.has(detailId)) {
      setDetailId(null);
    }
  }, [transactions, detailId]);

  function handleToggleCheck(id: string, shiftKey: boolean) {
    const { next, anchor } = toggleSelection(checkedIds, orderedIds, id, shiftKey, anchorId);
    setCheckedIds(next);
    setAnchorId(anchor);
  }

  function openMoveModal() {
    setTargetAccountId(openAccounts[0]?.id ?? '');
    setMoveError(null);
    setMoveOpen(true);
  }

  async function handleConfirmMove(e: React.FormEvent) {
    e.preventDefault();
    if (!targetAccountId || checkedIds.size === 0) return;
    setMoveNotice(null);
    setMoveError(null);
    try {
      const res = await moveTxs.mutateAsync({
        ids: [...checkedIds],
        targetAccountId,
      });
      setMoveOpen(false);
      setCheckedIds(new Set());
      setAnchorId(null);
      if (res.moved.length === 0 && res.skipped.length > 0) {
        setMoveNotice(
          `No transactions moved; skipped ${res.skipped.length} (reconciled, transfer, split part, or already in account).`,
        );
      } else if (res.skipped.length > 0) {
        setMoveNotice(
          `Moved ${res.moved.length} transaction${res.moved.length === 1 ? '' : 's'}; skipped ${res.skipped.length}.`,
        );
      } else {
        setMoveNotice(`Moved ${res.moved.length} transaction${res.moved.length === 1 ? '' : 's'}.`);
      }
    } catch (err) {
      setMoveError(err instanceof Error ? err.message : 'Failed to move transactions.');
    }
  }
  const hiddenRows = transactions.length - visibleGroups.reduce((sum, g) => sum + g.txs.length, 0);

  function handleCreate(data: CreateTransactionData) {
    if (data.categoryId?.startsWith('transfer:') && accountId) {
      const otherId = data.categoryId.slice('transfer:'.length);
      // An outflow sends money to the other account, an inflow brings it in from there
      const outflow = data.amount < 0;
      newTx.add(
        {
          kind: 'transfer',
          data: {
            fromAccountId: outflow ? accountId : otherId,
            toAccountId: outflow ? otherId : accountId,
            date: data.date,
            amount: Math.abs(data.amount),
            notes: data.notes,
          },
        },
        () => setShowAdd(false),
      );
      return;
    }
    newTx.add({ kind: 'transaction', data }, () => setShowAdd(false));
  }

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <TransactionFilters
        state={filters}
        onChange={(f) => {
          if (month && onClearMonth) onClearMonth();
          setFilters(f);
        }}
        categoryName={filters.categoryId ? categoryMap.get(filters.categoryId)?.name : undefined}
        externalMonth={month}
        externalRange={from && to ? `${formatDay(from)} – ${formatDay(to)}` : undefined}
      />
      <div className="px-4 py-2 border-b border-border-light bg-surface flex flex-wrap gap-2 justify-between items-center">
        <span className="text-xs text-text-tertiary">{transactions.length} transactions</span>
        {accountId && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => setShowImport(true)}>
              <Upload size={13} /> Import CSV
            </Button>
            <Button
              size="sm"
              disabled={!newTx.allowed}
              title={
                !newTx.allowed
                  ? 'Saving is paused until FlyBudget reconnects'
                  : newTx.onDevice
                    ? 'Saved on this device and sent when FlyBudget reconnects'
                    : undefined
              }
              onClick={startAdd}
            >
              <Plus size={13} /> Add Transaction
            </Button>
          </div>
        )}
      </div>

      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 overflow-y-auto">
          {checkedIds.size > 0 && !isPhone && (
            <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-4 py-2 bg-brand-50 border-b border-brand-200 text-sm">
              <div className="flex items-center gap-3">
                <span className="font-medium text-brand-700">{checkedIds.size} selected</span>
                <button
                  type="button"
                  onClick={() => setCheckedIds(new Set(orderedIds))}
                  className="text-xs text-brand-600 hover:underline"
                >
                  Select all ({orderedIds.length})
                </button>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!canSave || openAccounts.length === 0 || moveTxs.isPending}
                  title={
                    !canSave
                      ? 'Unavailable while offline'
                      : openAccounts.length === 0
                        ? 'No other open accounts available'
                        : undefined
                  }
                  onClick={openMoveModal}
                >
                  <ArrowRightLeft size={13} />
                  Move to account
                </Button>
                <button
                  type="button"
                  aria-label="Clear selection"
                  onClick={() => {
                    setCheckedIds(new Set());
                    setAnchorId(null);
                  }}
                  className="p-1 rounded text-text-tertiary hover:text-text hover:bg-surface"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}
          {moveNotice && (
            <div
              role="status"
              className="flex items-center justify-between px-4 py-2 bg-surface-alt border-b border-border text-xs text-text-secondary"
            >
              <span>{moveNotice}</span>
              <button
                type="button"
                aria-label="Dismiss notice"
                onClick={() => setMoveNotice(null)}
                className="p-0.5 text-text-tertiary hover:text-text"
              >
                <X size={12} />
              </button>
            </div>
          )}
          {/* Not in a category or month view: they may not belong there */}
          {!categoryId && !categoryIds?.length && !categoryGroupId && !month && (
            <>
              <WaitingTransactions
                accountId={accountId}
                categoryName={(id) => categoryMap.get(id)?.name}
                accountName={(id) => accountInfoMap.get(id)?.name}
              />
              <TransferSuggestions
                accountId={accountId}
                accountName={(id) => accountInfoMap.get(id)?.name}
              />
            </>
          )}
          {showAdd && accountId && !isPhone && (
            <TransactionFormRow
              accountId={accountId}
              groups={groups as CategoryGroup[]}
              payees={payees}
              accounts={accounts}
              onSave={handleCreate}
              onCancel={() => setShowAdd(false)}
            />
          )}

          {isLoading ? (
            <div className="px-4 py-10 text-center text-sm text-text-tertiary">Loading...</div>
          ) : transactions.length === 0 && (!showAdd || isPhone) ? (
            isFirstRun ? (
              <EmptyState
                icon={<Receipt size={26} />}
                title="No transactions yet"
                description={
                  accountId
                    ? 'Import a CSV file downloaded from your bank, or add transactions by hand as you spend.'
                    : 'Add transactions by hand, import a CSV file from an account page, or connect a bank to bring them in automatically.'
                }
                learnMoreHref={docsUrl('transactions')}
                actions={
                  accountId ? (
                    <>
                      <Button variant="secondary" onClick={() => setShowImport(true)}>
                        <Upload size={14} /> Import a CSV file
                      </Button>
                      <Button disabled={!newTx.allowed} onClick={startAdd}>
                        <Plus size={14} /> Add a transaction
                      </Button>
                    </>
                  ) : (
                    <>
                      <ButtonLink variant="secondary" to="/settings?tab=connections">
                        <Link2 size={14} /> Connect a bank
                      </ButtonLink>
                      {onAddTransaction && (
                        <Button disabled={!newTx.allowed} onClick={onAddTransaction}>
                          <Plus size={14} /> Add a transaction
                        </Button>
                      )}
                    </>
                  )
                }
              />
            ) : (
              <EmptyState
                compact
                icon={<SearchX size={20} />}
                title="No transactions found"
                description={
                  filtersChanged
                    ? 'Nothing matches your search and filters.'
                    : filters.datePreset === 'all'
                      ? 'There are no transactions here.'
                      : 'There are no transactions in this date range.'
                }
                actions={
                  (filtersChanged || filters.datePreset !== 'all') && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setFilters({ ...DEFAULT_FILTERS, datePreset: 'all' })}
                    >
                      {filtersChanged ? 'Clear filters' : 'Show all dates'}
                    </Button>
                  )
                }
              />
            )
          ) : (
            <>
              {visibleGroups.map((group) => (
                <div key={group.date}>
                  <div className="flex items-center justify-between px-4 py-2 bg-surface-alt border-b border-border-light">
                    <span className="text-sm font-medium text-text-secondary">
                      {formatDayLong(group.date)}
                    </span>
                    <span
                      className="text-sm font-medium text-text-secondary tabular-nums"
                      title={
                        !accountId && budgetCurrency
                          ? `In ${budgetCurrency}, at each day's rate`
                          : undefined
                      }
                    >
                      {accountId
                        ? formatMoney(group.total, ownCurrency)
                        : formatCurrency(group.total)}
                    </span>
                  </div>

                  {group.txs.map((tx) =>
                    isPhone ? (
                      <TransactionCard
                        key={tx.id}
                        tx={tx}
                        categoryEntry={
                          tx.categoryId ? (categoryMap.get(tx.categoryId) ?? null) : null
                        }
                        payees={payees}
                        accountName={
                          showAccountCol ? accountInfoMap.get(tx.accountId)?.name : undefined
                        }
                        isSelected={detailId === tx.id}
                        onOpenDetail={setDetailId}
                      />
                    ) : (
                      <TransactionRow
                        key={tx.id}
                        tx={tx}
                        categoryEntry={
                          tx.categoryId ? (categoryMap.get(tx.categoryId) ?? null) : null
                        }
                        categoryMap={categoryMap}
                        groups={groups as CategoryGroup[]}
                        payees={payees}
                        accountName={
                          showAccountCol ? accountInfoMap.get(tx.accountId)?.name : undefined
                        }
                        accountType={
                          showAccountCol ? accountInfoMap.get(tx.accountId)?.type : undefined
                        }
                        accountLogo={
                          showAccountCol ? accountInfoMap.get(tx.accountId)?.logo : undefined
                        }
                        showAccountCol={showAccountCol}
                        isSelected={detailId === tx.id}
                        checked={checkedIds.has(tx.id)}
                        anyChecked={checkedIds.size > 0}
                        onToggleCheck={handleToggleCheck}
                        onOpenDetail={setDetailId}
                        onFilterCategory={(catId) =>
                          setFilters((f) => ({ ...f, categoryId: catId, datePreset: 'all' }))
                        }
                        onFilterSearch={(search) =>
                          setFilters((f) => ({ ...f, search, datePreset: 'all' }))
                        }
                        transferAccounts={transferAccounts}
                      />
                    ),
                  )}
                </div>
              ))}
              {hiddenRows > 0 && (
                <div className="flex flex-col items-center gap-2 px-4 py-6">
                  <span className="text-xs text-text-tertiary">
                    Showing {transactions.length - hiddenRows} of {transactions.length} transactions
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setShown({ params, rows: shownRows + ROWS_PER_PAGE })}
                  >
                    Show {Math.min(hiddenRows, ROWS_PER_PAGE)} more
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

        {panelMounted && panelTx && !overlay && (
          <div className="w-96 shrink-0 overflow-hidden">
            <div
              className={`h-full transition-transform duration-200 ease-out ${panelVisible ? 'translate-x-0' : 'translate-x-full'}`}
              onTransitionEnd={handlePanelTransitionEnd}
            >
              <TransactionDetailPanel
                transaction={panelTx}
                categoryMap={categoryMap}
                groups={groups as CategoryGroup[]}
                payees={payees}
                accounts={accounts}
                accountName={accountInfoMap.get(panelTx.accountId)?.name}
                accountType={accountInfoMap.get(panelTx.accountId)?.type}
                accountLogo={accountInfoMap.get(panelTx.accountId)?.logo}
                onClose={() => setDetailId(null)}
              />
            </div>
          </div>
        )}
      </div>

      {/* Phones: the entry form in a sheet (splits and transfers included) */}
      {accountId && isPhone && (
        <Modal isOpen={showAdd} onClose={() => setShowAdd(false)} title="New transaction">
          <TransactionFormRow
            layout="sheet"
            accountId={accountId}
            groups={groups as CategoryGroup[]}
            payees={payees}
            accounts={accounts}
            onSave={handleCreate}
            onCancel={() => setShowAdd(false)}
          />
        </Modal>
      )}

      {accountId && (
        <ImportModal
          isOpen={showImport}
          onClose={() => setShowImport(false)}
          accountId={accountId}
        />
      )}

      <Modal
        isOpen={moveOpen}
        onClose={() => setMoveOpen(false)}
        title={`Move ${checkedIds.size} transaction${checkedIds.size === 1 ? '' : 's'} to account`}
      >
        <form onSubmit={handleConfirmMove} className="space-y-4">
          <div>
            <label
              htmlFor="move-target-account"
              className="block text-xs font-medium text-text-secondary mb-1.5"
            >
              Destination account
            </label>
            <select
              id="move-target-account"
              value={targetAccountId}
              onChange={(e) => setTargetAccountId(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm text-text bg-surface focus:border-brand-600 focus:outline-none focus:ring-1 focus:ring-brand-600"
            >
              {openAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <p className="text-xs text-text-tertiary">
            Reconciled transactions and transfers will be skipped automatically.
          </p>
          {moveError && <p className="text-xs text-negative">{moveError}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setMoveOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!targetAccountId || moveTxs.isPending}>
              {moveTxs.isPending ? 'Moving...' : 'Move'}
            </Button>
          </div>
        </form>
      </Modal>

      {panelMounted &&
        panelTx &&
        overlay &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex justify-end cursor-pointer"
            onClick={() => setDetailId(null)}
          >
            <div
              className={`absolute inset-0 bg-black/20 transition-opacity duration-200 ${panelVisible ? 'opacity-100' : 'opacity-0'}`}
            />
            <div
              className={`relative h-full transition-transform duration-200 ease-out ${panelVisible ? 'translate-x-0' : 'translate-x-full'}`}
              onClick={(e) => e.stopPropagation()}
              onTransitionEnd={handlePanelTransitionEnd}
            >
              <TransactionDetailPanel
                transaction={panelTx}
                categoryMap={categoryMap}
                groups={groups as CategoryGroup[]}
                payees={payees}
                accounts={accounts}
                accountName={accountInfoMap.get(panelTx.accountId)?.name}
                accountType={accountInfoMap.get(panelTx.accountId)?.type}
                accountLogo={accountInfoMap.get(panelTx.accountId)?.logo}
                onClose={() => setDetailId(null)}
              />
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
