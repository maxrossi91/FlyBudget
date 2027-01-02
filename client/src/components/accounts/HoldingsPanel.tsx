import { useState } from 'react';
import { format } from 'date-fns';
import { ChevronDown, ChevronRight, Pencil, RefreshCw } from 'lucide-react';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { CurrencyInput } from '../ui/CurrencyInput';
import { AmountFields, useAmountValidity } from '../ui/amountValidity';
import {
  useInvestmentPriceStatus,
  useRefreshInvestmentPrices,
  useSetManualTickerPrice,
} from '../../hooks/useInvestments';
import { formatMoney } from '../../utils/currency';
import type { Holding } from '../../types';

interface Props {
  holdings: Holding[];
  currency: string | null;
}

export function HoldingsPanel({ holdings, currency }: Props) {
  const [collapsed, setCollapsed] = useState(false);
  const [editing, setEditing] = useState<Holding | null>(null);
  const [manualPrice, setManualPrice] = useState(0);
  const [manualDate, setManualDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [manualError, setManualError] = useState<string | null>(null);

  const { data: priceStatus } = useInvestmentPriceStatus();
  const refreshPrices = useRefreshInvestmentPrices();
  const setManual = useSetManualTickerPrice();
  const { allValid, report } = useAmountValidity();

  if (holdings.length === 0) return null;

  const manualDateValid = /^\d{4}-\d{2}-\d{2}$/.test(manualDate);

  function openPriceEditor(h: Holding) {
    setEditing(h);
    setManualPrice(h.latestPrice);
    setManualDate(format(new Date(), 'yyyy-MM-dd'));
    setManualError(null);
  }

  async function saveManualPrice(e: React.FormEvent) {
    e.preventDefault();
    if (!editing || manualPrice <= 0 || !allValid || !manualDateValid) return;
    setManualError(null);
    try {
      await setManual.mutateAsync({
        symbol: editing.symbol,
        date: manualDate,
        price: manualPrice,
        currency,
      });
      setEditing(null);
    } catch (err) {
      setManualError(err instanceof Error ? err.message : 'Failed to save price');
    }
  }

  return (
    <div className="border-b border-border bg-surface shrink-0">
      <div className="px-6 py-2 flex items-center justify-between gap-2 bg-bg-subtle/60">
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-text-secondary hover:text-text"
        >
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          Holdings ({holdings.length})
        </button>
        {priceStatus?.enabled && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => refreshPrices.mutate(undefined)}
            disabled={refreshPrices.isPending}
          >
            <RefreshCw size={12} className={refreshPrices.isPending ? 'animate-spin' : ''} />
            {refreshPrices.isPending ? 'Refreshing...' : 'Refresh prices'}
          </Button>
        )}
      </div>

      {refreshPrices.isError && (
        <p role="alert" className="px-6 py-1.5 text-xs text-negative bg-bg-subtle/60">
          {refreshPrices.error instanceof Error
            ? refreshPrices.error.message
            : 'Failed to refresh prices'}
        </p>
      )}

      {!collapsed && (
        <div className="overflow-x-auto px-6 pb-3 pt-1">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-text-tertiary border-b border-border">
                <th className="py-1.5 pr-4 font-medium">Ticker</th>
                <th className="py-1.5 px-3 font-medium text-right">Shares</th>
                <th className="py-1.5 px-3 font-medium text-right">Avg Cost</th>
                <th className="py-1.5 px-3 font-medium text-right">Latest Price</th>
                <th className="py-1.5 px-3 font-medium text-right">Market Value</th>
                <th className="py-1.5 pl-3 font-medium text-right">Gain / Loss</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {holdings.map((h) => (
                <tr key={h.symbol} className="hover:bg-bg-subtle/40">
                  <td className="py-2 pr-4 font-semibold text-text">{h.symbol}</td>
                  <td className="py-2 px-3 text-right tabular-nums text-text-secondary">
                    {h.shares}
                  </td>
                  <td className="py-2 px-3 text-right tabular-nums text-text-secondary">
                    {formatMoney(h.avgCost, currency)}
                  </td>
                  <td className="py-2 px-3 text-right tabular-nums">
                    <button
                      type="button"
                      onClick={() => openPriceEditor(h)}
                      className="inline-flex items-center gap-1 text-text hover:text-brand-600 transition-colors"
                      title={`Price as of ${h.priceDate} (${h.priceSource}) — click to update`}
                    >
                      <span>{formatMoney(h.latestPrice, currency)}</span>
                      <Pencil size={11} className="text-text-tertiary" />
                    </button>
                  </td>
                  <td className="py-2 px-3 text-right tabular-nums font-medium text-text">
                    {formatMoney(h.marketValue, currency)}
                  </td>
                  <td
                    className={`py-2 pl-3 text-right tabular-nums font-medium ${
                      h.unrealizedGain > 0
                        ? 'text-positive'
                        : h.unrealizedGain < 0
                          ? 'text-negative'
                          : 'text-text-secondary'
                    }`}
                  >
                    {h.unrealizedGain > 0 ? '+' : ''}
                    {formatMoney(h.unrealizedGain, currency)}
                    {h.unrealizedGainPct !== null && (
                      <span className="ml-1 text-xs opacity-80">
                        ({h.unrealizedGainPct > 0 ? '+' : ''}
                        {h.unrealizedGainPct.toFixed(1)}%)
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        isOpen={!!editing}
        onClose={() => setEditing(null)}
        title={editing ? `Update ${editing.symbol} Price` : 'Update Price'}
      >
        <form onSubmit={saveManualPrice} className="space-y-3">
          <div>
            <label
              htmlFor="manual-price-date"
              className="block text-xs font-medium text-text-secondary mb-1"
            >
              Date
            </label>
            <input
              id="manual-price-date"
              type="date"
              value={manualDate}
              onChange={(e) => setManualDate(e.target.value)}
              className="block w-full rounded-md border border-border px-3 py-2 text-sm text-text bg-surface"
            />
          </div>
          <AmountFields report={report}>
            <div>
              <label
                htmlFor="manual-price-val"
                className="block text-xs font-medium text-text-secondary mb-1"
              >
                Price per share
              </label>
              <CurrencyInput
                id="manual-price-val"
                value={manualPrice}
                onChange={setManualPrice}
                currency={currency}
                className="block w-full rounded-md border border-border px-3 py-2 text-sm text-text bg-surface"
              />
            </div>
          </AmountFields>
          {manualError && (
            <p role="alert" className="text-xs text-negative">
              {manualError}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={manualPrice <= 0 || !allValid || !manualDateValid || setManual.isPending}
            >
              {setManual.isPending ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
