import { apiFetch } from './client';
import type {
  Holding,
  InvestmentPriceStatus,
  TickerSearchResult,
  Trade,
  TradeInput,
} from '../types';

export const getAccountHoldings = (accountId: string, asOf?: string) =>
  apiFetch<Holding[]>(
    `/investments/accounts/${accountId}/holdings${asOf ? `?asOf=${encodeURIComponent(asOf)}` : ''}`,
  );

export const getInvestmentPriceStatus = () =>
  apiFetch<InvestmentPriceStatus>('/investments/prices/status');

export const updateInvestmentPriceSettings = (data: { enabled?: boolean; url?: string | null }) =>
  apiFetch<InvestmentPriceStatus>('/investments/prices/settings', {
    method: 'PUT',
    body: JSON.stringify(data),
  });

export const refreshInvestmentPrices = (symbol?: string) =>
  apiFetch<{ updated: number }>('/investments/prices/refresh', {
    method: 'POST',
    body: JSON.stringify(symbol ? { symbol } : {}),
  });

export const searchTickers = (query: string) =>
  apiFetch<TickerSearchResult[]>(`/investments/tickers/search?q=${encodeURIComponent(query)}`);

export const getLatestTickerPrice = (symbol: string, accountId?: string) =>
  apiFetch<{
    symbol: string;
    price: number;
    date: string;
    source: string;
    currency?: string;
  } | null>(
    `/investments/prices/${encodeURIComponent(symbol)}/latest${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''}`,
  );

export const setManualTickerPrice = (data: {
  symbol: string;
  date: string;
  price: number;
  currency?: string | null;
}) =>
  apiFetch('/investments/prices', {
    method: 'POST',
    body: JSON.stringify({
      symbol: data.symbol,
      date: data.date,
      price: data.price,
      ...(data.currency ? { currency: data.currency } : {}),
    }),
  });

export const linkTransactionTrade = (transactionId: string, trade: TradeInput) =>
  apiFetch<Trade>(`/investments/transactions/${transactionId}/trade`, {
    method: 'PUT',
    body: JSON.stringify(trade),
  });

export const unlinkTransactionTrade = (transactionId: string) =>
  apiFetch<{ ok: boolean }>(`/investments/transactions/${transactionId}/trade`, {
    method: 'DELETE',
  });
