import { z } from 'zod';
import { Currency, MinorUnits, Money } from './money.ts';

const Id = z.string().min(1).max(100);

export const PlayerParams = z.object({ playerId: Id });

export const DepositRequest = z.object({
  transactionId: Id,
  amount: MinorUnits.positive(),
  currency: Currency,
});
export type DepositRequest = z.infer<typeof DepositRequest>;

export const DebitRequest = z.object({
  transactionId: Id,
  roundId: Id,
  playerId: Id,
  amount: MinorUnits.positive(),
  currency: Currency,
});
export type DebitRequest = z.infer<typeof DebitRequest>;

// amount may be 0: a lost round still sends a credit to close the round.
export const CreditRequest = DebitRequest.extend({ amount: MinorUnits });
export type CreditRequest = z.infer<typeof CreditRequest>;

export const RollbackRequest = z.object({
  transactionId: Id,
  originalTransactionId: Id, // the debit to reverse
  roundId: Id,
  playerId: Id,
});
export type RollbackRequest = z.infer<typeof RollbackRequest>;

export const BalanceResponse = z.object({ playerId: Id, balance: Money });
export type BalanceResponse = z.infer<typeof BalanceResponse>;

export const OperationResponse = z.object({ transactionId: Id, playerId: Id, balance: Money });
export type OperationResponse = z.infer<typeof OperationResponse>;

export const ErrorCode = z.enum([
  'VALIDATION_ERROR',
  'BAD_REQUEST',
  'CURRENCY_MISMATCH',
  'PLAYER_NOT_FOUND',
  'IDEMPOTENCY_CONFLICT',
  'INSUFFICIENT_FUNDS',
  'ROUND_NOT_FOUND',
  'ROUND_CLOSED',
  'ROUND_ROLLED_BACK',
  'ROUND_ALREADY_DEBITED',
  'TRANSACTION_ROLLED_BACK',
  'ROLLBACK_NOT_ALLOWED',
  'INTERNAL',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorResponse = z.object({ error: z.object({ code: ErrorCode, message: z.string() }) });
export type ErrorResponse = z.infer<typeof ErrorResponse>;
