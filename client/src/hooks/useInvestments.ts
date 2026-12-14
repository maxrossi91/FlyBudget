import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getAccountHoldings,
  getInvestmentPriceStatus,
  refreshInvestmentPrices,
  setManualTickerPrice,
  updateInvestmentPriceSettings,
} from '../api/investments';

export function useAccountHoldings(accountId: string, enabled = true) {
  return useQuery({
    queryKey: ['holdings', accountId],
    queryFn: () => getAccountHoldings(accountId),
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
