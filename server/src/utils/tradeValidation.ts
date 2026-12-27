import { z } from 'zod';
import { normalizeQuantity, parseQuantityScaled } from './decimal.js';

export const symbolSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .transform((s) => s.toUpperCase())
  .refine((s) => /^[A-Z0-9.-]+$/.test(s), 'Symbol may contain letters, numbers, dots, or hyphens');

export const quantitySchema = z
  .string()
  .trim()
  .refine((q) => {
    const scaled = parseQuantityScaled(q);
    return scaled !== null && scaled > 0n && normalizeQuantity(q) !== null;
  }, 'Quantity must be a positive decimal with up to 8 decimal places');

export const tradeSchema = z.object({
  tradeType: z.enum(['buy', 'sell']),
  symbol: symbolSchema,
  assetType: z.enum(['Stock', 'ETF', 'Mutual Fund', 'Crypto']).nullable().optional(),
  quantity: quantitySchema,
  price: z.number().int().min(0).max(1e13),
  fee: z.number().int().min(0).max(1e13).default(0),
});

export type TradeInput = z.infer<typeof tradeSchema>;
