import { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { CurrencyInput } from '../ui/CurrencyInput';
import { AmountFields, useAmountValidity } from '../ui/amountValidity';
import { useCreateTransaction } from '../../hooks/useTransactions';
import { useAccountCurrency } from '../../hooks/useCurrency';
import { formatMoney } from '../../utils/currency';
import type { Holding } from '../../types';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  accountId: string;
  holdings?: Holding[];
}

const inputClass =
  'block w-full rounded-md border border-border px-3 py-2 text-sm text-text bg-surface placeholder-text-disabled focus:border-brand-600 focus:outline-none focus:ring-1 focus:ring-brand-600';

const QTY_RE = /^\d{1,12}(?:\.\d{1,8})?$/;

export function TradeModal({ isOpen, onClose, accountId, holdings = [] }: Props) {
  const [tradeType, setTradeType] = useState<'buy' | 'sell'>('buy');
  const [symbol, setSymbol] = useState('');
  const [date, setDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [quantity, setQuantity] = useState('');
  const [price, setPrice] = useState(0);
  const [fee, setFee] = useState(0);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);

  const currency = useAccountCurrency()(accountId);
  const createTx = useCreateTransaction();
  const { allValid: amountValid, report } = useAmountValidity();

  useEffect(() => {
    if (!isOpen) return;
    setTradeType('buy');
    setSymbol('');
    setDate(format(new Date(), 'yyyy-MM-dd'));
    setQuantity('');
    setPrice(0);
    setFee(0);
    setNotes('');
    setError(null);
  }, [isOpen]);

  const cleanSymbol = symbol.trim().toUpperCase();
  const matchedHolding = holdings.find((h) => h.symbol === cleanSymbol);
  const qtyNum = QTY_RE.test(quantity.trim()) ? Number(quantity.trim()) : 0;
  const grossCents = Math.round(qtyNum * price);
  const totalCash = tradeType === 'buy' ? -(grossCents + fee) : grossCents - fee;

  const symbolValid = /^[A-Z0-9.-]{1,20}$/.test(cleanSymbol);
  const qtyValid = qtyNum > 0;
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const canSubmit = symbolValid && qtyValid && price >= 0 && amountValid && dateValid && !createTx.isPending;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setError(null);
    try {
      await createTx.mutateAsync({
        accountId,
        date,
        amount: totalCash,
        payeeName: `${tradeType === 'buy' ? 'Buy' : 'Sell'} ${cleanSymbol}`,
        notes: notes.trim() || null,
        trade: {
          tradeType,
          symbol: cleanSymbol,
          quantity: quantity.trim(),
          price,
          fee,
        },
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save trade');
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Record Trade">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-2 gap-2 p-1 bg-bg-subtle rounded-lg">
          <button
            type="button"
            onClick={() => setTradeType('buy')}
            className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-md text-sm font-medium transition-colors ${
              tradeType === 'buy'
                ? 'bg-surface text-text shadow-sm'
                : 'text-text-secondary hover:text-text'
            }`}
          >
            <ArrowDownLeft size={15} className="text-brand-600" />
            Buy
          </button>
          <button
            type="button"
            onClick={() => setTradeType('sell')}
            className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-md text-sm font-medium transition-colors ${
              tradeType === 'sell'
                ? 'bg-surface text-text shadow-sm'
                : 'text-text-secondary hover:text-text'
            }`}
          >
            <ArrowUpRight size={15} className="text-positive" />
            Sell
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="trade-symbol" className="block text-xs font-medium text-text-secondary mb-1">
              Ticker symbol
            </label>
            <input
              id="trade-symbol"
              type="text"
              list="trade-held-symbols"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              placeholder="e.g. AAPL, VTI"
              className={inputClass}
              autoFocus
            />
            <datalist id="trade-held-symbols">
              {holdings.map((h) => (
                <option key={h.symbol} value={h.symbol} />
              ))}
            </datalist>
            {matchedHolding && (
              <p className="mt-1 text-[11px] text-text-tertiary">
                Held: {matchedHolding.shares} shares
              </p>
            )}
          </div>
          <div>
            <label htmlFor="trade-date" className="block text-xs font-medium text-text-secondary mb-1">
              Date
            </label>
            <input
              id="trade-date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className={inputClass}
            />
          </div>
        </div>

        <AmountFields report={report}>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="trade-qty" className="block text-xs font-medium text-text-secondary mb-1">
                Shares / Quantity
              </label>
              <input
                id="trade-qty"
                type="text"
                inputMode="decimal"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                placeholder="e.g. 10 or 2.5"
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="trade-price" className="block text-xs font-medium text-text-secondary mb-1">
                Price per share
              </label>
              <CurrencyInput
                value={price}
                onChange={setPrice}
                currency={currency}
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label htmlFor="trade-fee" className="block text-xs font-medium text-text-secondary mb-1">
              Fee / Commission (optional)
            </label>
            <CurrencyInput
              value={fee}
              onChange={setFee}
              currency={currency}
              className={inputClass}
            />
          </div>
        </AmountFields>

        <div>
          <label htmlFor="trade-notes" className="block text-xs font-medium text-text-secondary mb-1">
            Notes (optional)
          </label>
          <input
            id="trade-notes"
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Order reference or memo"
            className={inputClass}
          />
        </div>

        <div className="rounded-lg bg-bg-subtle px-3 py-2.5 flex items-center justify-between text-sm">
          <span className="text-text-secondary">
            {tradeType === 'buy' ? 'Total cash deducted' : 'Net cash proceeds'}
          </span>
          <span
            className={`font-semibold tabular-nums ${
              totalCash < 0 ? 'text-negative' : totalCash > 0 ? 'text-positive' : 'text-text'
            }`}
          >
            {formatMoney(totalCash, currency)}
          </span>
        </div>

        {error && <p className="text-xs text-negative">{error}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!canSubmit}>
            {createTx.isPending
              ? 'Saving...'
              : tradeType === 'buy'
                ? 'Record Buy'
                : 'Record Sell'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
