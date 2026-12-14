import { useEffect, useRef, useState } from 'react';
import { format } from 'date-fns';
import { ArrowDownLeft, ArrowUpRight, ChevronDown } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { CurrencyInput } from '../ui/CurrencyInput';
import { AmountFields, useAmountValidity } from '../ui/amountValidity';
import { CategoryPicker } from './CategoryPicker';
import { selectorInputClass } from './MerchantSelect';
import { useCreateTransaction } from '../../hooks/useTransactions';
import { useAccountCurrency } from '../../hooks/useCurrency';
import { getLatestTickerPrice, searchTickers } from '../../api/investments';
import { formatMoney } from '../../utils/currency';
import type { CategoryGroup, Holding, TickerSearchResult, TradeAssetType } from '../../types';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  accountId: string;
  holdings?: Holding[];
}

const inputClass =
  'block w-full rounded-md border border-border px-3 py-2 text-sm text-text bg-surface placeholder-text-disabled focus:border-brand-600 focus:outline-none focus:ring-1 focus:ring-brand-600';

const QTY_RE = /^\d{1,12}(?:\.\d{1,8})?$/;
const ASSET_TYPES: TradeAssetType[] = ['Stock', 'ETF', 'Mutual Fund', 'Crypto'];
const TRADE_CATEGORY_GROUPS: CategoryGroup[] = [
  {
    id: 'investment-asset-types',
    name: 'Investment Type',
    isIncome: 0,
    sortOrder: 0,
    createdAt: '',
    categories: ASSET_TYPES.map((t, i) => ({
      id: t,
      groupId: 'investment-asset-types',
      name: t,
      icon: null,
      budgetType: null,
      sortOrder: i,
      createdAt: '',
    })),
  },
];

export function TradeModal({ isOpen, onClose, accountId, holdings = [] }: Props) {
  const [tradeType, setTradeType] = useState<'buy' | 'sell'>('buy');
  const [symbol, setSymbol] = useState('');
  const [assetType, setAssetType] = useState<TradeAssetType>('Stock');
  const [date, setDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [quantity, setQuantity] = useState('');
  const [price, setPrice] = useState(0);
  const [fee, setFee] = useState(0);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<TickerSearchResult[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [showCategoryPicker, setShowCategoryPicker] = useState(false);

  const symbolBoxRef = useRef<HTMLDivElement>(null);
  const currency = useAccountCurrency()(accountId);
  const createTx = useCreateTransaction();
  const { allValid: amountValid, report } = useAmountValidity();

  useEffect(() => {
    if (!isOpen) return;
    setTradeType('buy');
    setSymbol('');
    setAssetType('Stock');
    setDate(format(new Date(), 'yyyy-MM-dd'));
    setQuantity('');
    setPrice(0);
    setFee(0);
    setNotes('');
    setError(null);
    setSuggestions([]);
    setShowSuggestions(false);
    setShowCategoryPicker(false);
  }, [isOpen]);

  // Close dropdown on outside click
  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (symbolBoxRef.current && !symbolBoxRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  // Debounced ticker search: combines local held tickers + opt-in API search
  useEffect(() => {
    if (!isOpen) return;
    const q = symbol.trim().toUpperCase();
    const localMatches: TickerSearchResult[] = holdings
      .filter((h) => !q || h.symbol.includes(q))
      .map((h) => ({ symbol: h.symbol, name: `${h.shares} shares held`, assetType: 'Stock' }));

    if (!q) {
      setSuggestions(localMatches);
      return;
    }

    let cancelled = false;
    setSuggestions(localMatches);
    const timer = setTimeout(async () => {
      try {
        const remote = await searchTickers(q);
        if (cancelled) return;
        const seen = new Set(remote.map((r) => r.symbol));
        const merged = [...remote, ...localMatches.filter((l) => !seen.has(l.symbol))];
        setSuggestions(merged.slice(0, 8));
      } catch {
        // Keep local matches if API search is unavailable
      }
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, symbol, holdings]);

  const cleanSymbol = symbol.trim().toUpperCase();
  const matchedHolding = holdings.find((h) => h.symbol === cleanSymbol);
  const qtyNum = QTY_RE.test(quantity.trim()) ? Number(quantity.trim()) : 0;
  const heldNum = matchedHolding ? Number(matchedHolding.shares) : 0;
  const oversold = tradeType === 'sell' && qtyNum > 0 && qtyNum > heldNum;
  const grossCents = Math.round(qtyNum * price);
  const totalCash = tradeType === 'buy' ? -(grossCents + fee) : grossCents - fee;

  const symbolValid = /^[A-Z0-9.-]{1,20}$/.test(cleanSymbol);
  const qtyValid = qtyNum > 0;
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const canSubmit =
    symbolValid &&
    qtyValid &&
    !oversold &&
    price >= 0 &&
    amountValid &&
    dateValid &&
    !createTx.isPending;

  async function selectSuggestion(item: TickerSearchResult) {
    setSymbol(item.symbol);
    setAssetType(item.assetType);
    setShowSuggestions(false);
    const held = holdings.find((h) => h.symbol === item.symbol);
    if (held && held.latestPrice > 0) {
      setPrice(held.latestPrice);
    }
    try {
      const latest = await getLatestTickerPrice(item.symbol);
      if (latest && latest.price > 0) {
        setPrice(latest.price);
      }
    } catch {
      // Ignore if latest price lookup fails
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setError(null);
    try {
      await createTx.mutateAsync({
        accountId,
        date,
        amount: totalCash,
        payeeName: cleanSymbol,
        notes: notes.trim() || null,
        trade: {
          tradeType,
          symbol: cleanSymbol,
          assetType,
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
          <div ref={symbolBoxRef} className="relative">
            <label htmlFor="trade-symbol" className="block text-xs font-medium text-text-secondary mb-1">
              Ticker symbol
            </label>
            <input
              id="trade-symbol"
              type="text"
              value={symbol}
              onFocus={() => setShowSuggestions(true)}
              onChange={(e) => {
                setSymbol(e.target.value.toUpperCase());
                setShowSuggestions(true);
              }}
              placeholder="e.g. AAPL, VTI"
              className={inputClass}
              autoComplete="off"
              autoFocus
            />
            {showSuggestions && suggestions.length > 0 && (
              <ul className="absolute z-20 left-0 right-0 mt-1 max-h-48 overflow-y-auto rounded-md border border-border bg-surface shadow-lg divide-y divide-border-light">
                {suggestions.map((item) => (
                  <li key={`${item.symbol}-${item.assetType}`}>
                    <button
                      type="button"
                      onClick={() => selectSuggestion(item)}
                      className="w-full px-2.5 py-1.5 text-left hover:bg-bg-subtle flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="min-w-0 truncate">
                        <span className="font-semibold text-text">{item.symbol}</span>
                        <span className="ml-1.5 text-text-tertiary truncate">{item.name}</span>
                      </span>
                      <span className="shrink-0 px-1.5 py-0.5 rounded bg-bg-subtle text-text-secondary text-[10px]">
                        {item.assetType}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {matchedHolding && (
              <p className="mt-1 text-[11px] text-text-tertiary">
                Held: {matchedHolding.shares} shares
              </p>
            )}
          </div>
          <div className="relative">
            <label className="block text-xs font-medium text-text-secondary mb-1">
              Category
            </label>
            <button
              type="button"
              onClick={() => setShowCategoryPicker((o) => !o)}
              aria-label={`Category: ${assetType}`}
              aria-expanded={showCategoryPicker}
              className={`${selectorInputClass} text-left flex items-center justify-between cursor-pointer`}
            >
              <span className="text-text truncate">{assetType}</span>
              <ChevronDown size={14} className="text-text-tertiary shrink-0" />
            </button>
            {showCategoryPicker && (
              <CategoryPicker
                value={assetType}
                onChange={(id) => {
                  if (id && ASSET_TYPES.includes(id as TradeAssetType)) {
                    setAssetType(id as TradeAssetType);
                  }
                  setShowCategoryPicker(false);
                }}
                groups={TRADE_CATEGORY_GROUPS}
                onClose={() => setShowCategoryPicker(false)}
              />
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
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
            {oversold && (
              <p className="mt-1 text-[11px] text-negative">
                Only {matchedHolding?.shares ?? '0'} shares held
              </p>
            )}
          </div>
        </div>

        <AmountFields report={report}>
          <div className="grid grid-cols-2 gap-3">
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
            <div>
              <label htmlFor="trade-fee" className="block text-xs font-medium text-text-secondary mb-1">
                Fee / Commission
              </label>
              <CurrencyInput
                value={fee}
                onChange={setFee}
                currency={currency}
                className={inputClass}
              />
            </div>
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
