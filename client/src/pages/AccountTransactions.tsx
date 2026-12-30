import { useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { CheckSquare, ChevronRight, Landmark, Pencil, RefreshCw, TrendingUp } from 'lucide-react';
import { useAccounts } from '../hooks/useAccounts';
import { useAccountHoldings } from '../hooks/useInvestments';
import { Badge } from '../components/ui/Badge';
import { Button, ButtonLink } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { formatCurrency, formatMoney } from '../utils/currency';
import { TransactionTable } from '../components/transactions/TransactionTable';
import { TradeModal } from '../components/transactions/TradeModal';
import { AccountIcon } from '../components/accounts/AccountIcon';
import { EditAccountModal } from '../components/accounts/EditAccountModal';
import { HoldingsPanel } from '../components/accounts/HoldingsPanel';
import { UpdateValueModal } from '../components/accounts/UpdateValueModal';
import { accountTypeInfo } from '../utils/accountTypes';
import { CurrencyDifference } from '../components/currency/CurrencyDifference';

export default function AccountTransactionsPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: accounts = [], isLoading } = useAccounts();
  const account = accounts.find((a) => a.id === id);
  const [editOpen, setEditOpen] = useState(false);
  const [updateValueOpen, setUpdateValueOpen] = useState(false);
  const [tradeOpen, setTradeOpen] = useState(false);
  const isInvestment = account ? accountTypeInfo(account.type).group === 'investments' : false;
  const { data: holdings = [] } = useAccountHoldings(account?.id ?? '', isInvestment);

  if (!account) {
    if (isLoading) return null;
    return (
      <EmptyState
        icon={<Landmark size={26} />}
        title="Account not found"
        description="It may have been closed or deleted, or the link is out of date."
        actions={<ButtonLink to="/accounts">Go to Accounts</ButtonLink>}
      />
    );
  }
  const typeInfo = accountTypeInfo(account.type);

  return (
    <div className="flex flex-col h-full">
      <div className="px-6 py-3 border-b border-border bg-surface shrink-0">
        <div className="flex items-center gap-1.5 text-xs text-text-tertiary mb-1">
          <Link to="/accounts" className="hover:text-brand-600 transition-colors">
            Accounts
          </Link>
          <ChevronRight size={11} />
          <span className="text-text-secondary">{account.name}</span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <AccountIcon name={account.name} type={account.type} logo={account.logo} size="md" />
            <h1 className="text-lg font-semibold text-text">{account.name}</h1>
            <Badge variant={account.type} />
            <span
              className={`text-base font-medium tabular-nums ${account.balance < 0 ? 'text-negative' : 'text-text-secondary'}`}
            >
              {formatMoney(account.balance, account.currency)}
            </span>
            {account.rateDate && account.mainBalance !== null && (
              <span className="text-sm tabular-nums text-text-tertiary">
                ≈ {formatCurrency(account.mainBalance)}
              </span>
            )}
            <CurrencyDifference account={account} />
            {isInvestment && (
              <span className="text-xs text-text-tertiary tabular-nums">
                Cash: {formatMoney(account.cashBalance ?? account.balance, account.currency)} ·
                Holdings: {formatMoney(account.holdingsValue ?? 0, account.currency)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isInvestment && (
              <Button variant="primary" size="sm" onClick={() => setTradeOpen(true)}>
                <TrendingUp size={13} /> Trade
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setEditOpen(true)}>
              <Pencil size={13} /> Edit
            </Button>
            {/* Property and loans are usually tracked by value, not transactions */}
            {!typeInfo.onBudget && !isInvestment && (
              <Button variant="secondary" size="sm" onClick={() => setUpdateValueOpen(true)}>
                <RefreshCw size={13} /> {typeInfo.liability ? 'Update balance' : 'Update value'}
              </Button>
            )}
            {typeInfo.group !== 'property' && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => navigate(`/accounts/${account.id}/reconcile`)}
              >
                <CheckSquare size={13} /> Reconcile
              </Button>
            )}
          </div>
        </div>
      </div>
      {isInvestment && <HoldingsPanel holdings={holdings} currency={account.currency} />}
      <TransactionTable accountId={account.id} />
      <EditAccountModal account={editOpen ? account : null} onClose={() => setEditOpen(false)} />
      {updateValueOpen && (
        <UpdateValueModal account={account} onClose={() => setUpdateValueOpen(false)} />
      )}
      {isInvestment && (
        <TradeModal
          isOpen={tradeOpen}
          onClose={() => setTradeOpen(false)}
          accountId={account.id}
          holdings={holdings}
        />
      )}
    </div>
  );
}
