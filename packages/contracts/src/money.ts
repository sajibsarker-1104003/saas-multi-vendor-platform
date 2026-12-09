import { z } from 'zod';

export const CurrencyCodeSchema = z.enum(['USD', 'BDT']);
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

export const MoneySchema = z.object({
  amountMinor: z.number().int(),
  currency: CurrencyCodeSchema,
});

export type Money = z.infer<typeof MoneySchema>;

export function toMinorUnits(majorAmount: number): number {
  return Math.round(majorAmount * 100);
}

export function fromMinorUnits(minorAmount: number): string {
  return (minorAmount / 100).toFixed(2);
}
