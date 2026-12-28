export const TRADE_QTY_RE = /^\d{1,12}(?:\.\d{1,8})?$/;

export function parseTradeQty(quantity: string): number {
  const trimmed = quantity.trim();
  return TRADE_QTY_RE.test(trimmed) ? Number(trimmed) : 0;
}

export function computeTradePreview(params: {
  tradeType: 'buy' | 'sell';
  quantity: string;
  price: number;
  fee: number;
  heldShares: number;
  existingSoldSameSymbol?: number;
}): {
  qtyNum: number;
  heldNum: number;
  oversold: boolean;
  grossCents: number;
  totalCash: number;
} {
  const qtyNum = parseTradeQty(params.quantity);
  const heldNum = params.heldShares + (params.existingSoldSameSymbol ?? 0);
  const oversold = params.tradeType === 'sell' && qtyNum > 0 && qtyNum > heldNum;
  const grossCents = Math.round(qtyNum * params.price);
  const totalCash =
    params.tradeType === 'buy' ? -(grossCents + params.fee) : grossCents - params.fee;
  return { qtyNum, heldNum, oversold, grossCents, totalCash };
}
