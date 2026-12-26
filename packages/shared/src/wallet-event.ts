import { z } from 'zod';
import { Currency } from './money.ts';

// Published by the wallet for every ledger entry. Delivered at least once and in any order;
// transactionId identifies the event.
export const WalletEvent = z.object({
  transactionId: z.string().min(1),
  playerId: z.string().min(1),
  roundId: z.string().nullable(), // null for deposits
  type: z.enum(['deposit', 'debit', 'credit', 'rollback']),
  amount: z.number().int(), // signed minor units, as in the ledger: a debit is negative
  currency: Currency,
  createdAt: z.iso.datetime(),
});
export type WalletEvent = z.infer<typeof WalletEvent>;
