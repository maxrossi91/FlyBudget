import { useState, useEffect } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '../ui/Button';
import { SavingPausedHint } from '../connection/SavingPausedHint';
import { useCanSave } from '../../hooks/useConnection';
import {
  useInvestmentPriceStatus,
  useRefreshInvestmentPrices,
  useUpdateInvestmentPriceSettings,
} from '../../hooks/useInvestments';
import { formatDay } from '../../utils/dates';
import { IS_DEMO } from '../../demo/demoApi';

export function InvestmentPriceSettings() {
  const { data: status } = useInvestmentPriceStatus();
  const canSave = useCanSave();
  const updateSettings = useUpdateInvestmentPriceSettings();
  const refresh = useRefreshInvestmentPrices();
  const [url, setUrl] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const savedUrl = status?.url ?? '';
  useEffect(() => {
    setUrl(savedUrl);
  }, [savedUrl]);

  async function handleToggle(enabled: boolean) {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      await updateSettings.mutateAsync({ enabled });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to update price settings.');
    }
  }

  async function handleSaveUrl(e: React.FormEvent) {
    e.preventDefault();
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      await updateSettings.mutateAsync({ url: url.trim() || null });
      setStatusMessage('Price server URL saved.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save price server URL.');
    }
  }

  async function handleRefresh() {
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      const res = await refresh.mutateAsync(undefined);
      setStatusMessage(`Updated ${res.updated} end-of-day price entries.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to refresh prices.');
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-text">End-of-Day Ticker Prices</h2>
        <p className="text-sm text-text-secondary mt-1">
          Download daily closing prices for tickers held in your investment accounts and store them
          locally in your database. Off by default: FlyBudget only contacts an external price server
          when you turn this on.
        </p>
      </div>

      {IS_DEMO ? (
        <p className="text-sm text-text-secondary rounded-lg border border-border bg-bg-subtle p-4">
          Automatic price downloads are disabled in the in-browser demo. You can still enter or
          update ticker prices manually from any investment account&apos;s Holdings table.
        </p>
      ) : (
        <div className="space-y-4 rounded-lg border border-border p-4 bg-surface">
          <SavingPausedHint />
          <label className="flex items-start gap-3 cursor-pointer max-md:min-h-11">
            <input
              type="checkbox"
              checked={status?.enabled ?? false}
              onChange={(e) => handleToggle(e.target.checked)}
              disabled={!canSave || updateSettings.isPending}
              className="mt-1 rounded border-border text-brand-600 focus:ring-brand-600"
            />
            <div>
              <div className="text-sm font-medium text-text">
                Automatically fetch end-of-day ticker prices
              </div>
              <div className="text-xs text-text-tertiary">
                Refreshes daily closing prices for all traded symbols at most once every 12 hours.
              </div>
            </div>
          </label>

          <form onSubmit={handleSaveUrl} className="space-y-2 pt-2 border-t border-border-light">
            <label
              htmlFor="price-server-url"
              className="block text-xs font-medium text-text-secondary"
            >
              Custom price server URL (optional, must be https://)
            </label>
            <div className="flex gap-2">
              <input
                id="price-server-url"
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                disabled={!canSave}
                placeholder="https://query1.finance.yahoo.com/v8/finance/chart"
                className="flex-1 rounded-md border border-border px-3 py-1.5 text-sm text-text bg-surface max-md:min-h-11"
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                disabled={!canSave || updateSettings.isPending || url.trim() === savedUrl}
              >
                Save URL
              </Button>
            </div>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-light">
            <div className="text-xs text-text-tertiary">
              {status?.lastFetchedAt
                ? `Last updated: ${formatDay(status.lastFetchedAt.slice(0, 10))}`
                : 'Never fetched yet'}
              {status?.lastError && (
                <span className="block text-negative mt-0.5">{status.lastError}</span>
              )}
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleRefresh}
              disabled={!canSave || refresh.isPending}
            >
              <RefreshCw size={13} className={refresh.isPending ? 'animate-spin' : ''} />
              {refresh.isPending ? 'Refreshing...' : 'Refresh prices now'}
            </Button>
          </div>

          {statusMessage && (
            <p role="status" className="text-xs text-text-secondary">
              {statusMessage}
            </p>
          )}
          {errorMessage && (
            <p role="alert" className="text-xs text-negative">
              {errorMessage}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
