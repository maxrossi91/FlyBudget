import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getAccountHoldings,
  getInvestmentPriceStatus,
  linkTransactionTrade,
  refreshInvestmentPrices,
  setManualTickerPrice,
  unlinkTransactionTrade,
  updateInvestmentPriceSettings,
} from '../api/investments';
import type { TradeInput } from '../types';

export function useAccountHoldings(accountId: string, enabled = true, asOf?: string) {
  return useQuery({
    queryKey: ['holdings', accountId, asOf ?? ''],
    queryFn: () => getAccountHoldings(accountId, asOf),
    enabled: enabled && !!accountId,
  });
}

export function useInvestmentPriceStatus() {
  return useQuery({
    queryKey: ['investment-prices-status'],
    queryFn: getInvestmentPriceStatus,
  });
}

export function useUpdateInvestmentPriceSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: updateInvestmentPriceSettings,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['investment-prices-status'] });
    },
  });
}

export function useRefreshInvestmentPrices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (symbol?: string) => refreshInvestmentPrices(symbol),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['investment-prices-status'] });
      qc.invalidateQueries({ queryKey: ['holdings'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['reports'] });
    },
  });
}

export function useSetManualTickerPrice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: setManualTickerPrice,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['holdings'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['reports'] });
    },
  });
}

export function useLinkTransactionTrade() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ transactionId, trade }: { transactionId: string; trade: TradeInput }) =>
      linkTransactionTrade(transactionId, trade),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['transactions'] });
      qc.invalidateQueries({ queryKey: ['holdings'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['reports'] });
      qc.invalidateQueries({ queryKey: ['budget'] });
    },
  });
}

export function useUnlinkTransactionTrade() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (transactionId: string) => unlinkTransactionTrade(transactionId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['transactions'] });
      qc.invalidateQueries({ queryKey: ['holdings'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      qc.invalidateQueries({ queryKey: ['reports'] });
      qc.invalidateQueries({ queryKey: ['budget'] });
    },
  });
}
