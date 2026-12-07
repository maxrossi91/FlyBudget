import { apiFetch } from './client';
import type { Holding, InvestmentPriceStatus } from '../types';

export const getAccountHoldings = (accountId: string) =>
  apiFetch<Holding[]>(`/investments/accounts/${accountId}/holdings`);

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
