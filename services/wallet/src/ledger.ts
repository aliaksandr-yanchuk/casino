import type pg from 'pg';
import {
  fromDb,
  money,
  type BalanceResponse,
  type CreditRequest,
  type DebitRequest,
  type DepositRequest,
  type ErrorCode,
  type OperationResponse,
} from '@casino/shared';

export class WalletError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  constructor(code: ErrorCode, statusCode: number, message: string) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

type MovementType = 'deposit' | 'debit' | 'credit';

interface Movement {
  type: MovementType;
  transactionId: string;
  playerId: string;
  roundId: string | null;
  amount: number; // unsigned, as the caller sent it
  currency: string;
}

interface EntryRow {
  transaction_id: string;
  player_id: string;
  round_id: string | null;
  type: string;
  amount: string; // pg returns BIGINT as a string
  currency: string;
  balance_after: string;
}

export async function getBalance(pool: pg.Pool, playerId: string): Promise<BalanceResponse> {
  const { rows } = await pool.query<{ balance: string; currency: string }>(
    'SELECT balance, currency FROM accounts WHERE player_id = $1',
    [playerId],
  );
  const account = rows[0];
  if (!account) throw playerNotFound(playerId);
  return { playerId, balance: fromDb(account.balance, account.currency) };
}

export function deposit(pool: pg.Pool, playerId: string, req: DepositRequest) {
  return applyMovement(pool, { type: 'deposit', playerId, roundId: null, ...req });
}

export function debit(pool: pg.Pool, req: DebitRequest) {
  return applyMovement(pool, { type: 'debit', ...req });
}

export function credit(pool: pg.Pool, req: CreditRequest) {
  return applyMovement(pool, { type: 'credit', ...req });
}

async function applyMovement(pool: pg.Pool, m: Movement): Promise<OperationResponse> {
  try {
    return await inTransaction(pool, (client) => applyLocked(client, m));
  } catch (err) {
    // The same transactionId was committed at the same moment for a *different* player.
    // The account row lock didn't make us wait (different row), so the UNIQUE constraint
    // stopped us instead. The other request has committed by now: replay it or reject.
    if (isDuplicateTransactionId(err)) {
      const existing = await findEntry(pool, m.transactionId);
      if (existing) return replayOrConflict(existing, m);
    }
    throw err;
  }
}

async function applyLocked(client: pg.PoolClient, m: Movement): Promise<OperationResponse> {
  if (m.type === 'deposit') {
    // The first deposit creates the account and fixes its currency.
    await client.query(
      'INSERT INTO accounts (player_id, currency) VALUES ($1, $2) ON CONFLICT (player_id) DO NOTHING',
      [m.playerId, m.currency],
    );
  }

  // Lock the player's account row until COMMIT. Every money movement for this player
  // queues here, so two requests can never both see the same balance and both spend it.
  const { rows } = await client.query<{ balance: string; currency: string }>(
    'SELECT balance, currency FROM accounts WHERE player_id = $1 FOR UPDATE',
    [m.playerId],
  );
  const account = rows[0];
  if (!account) throw playerNotFound(m.playerId);

  // Idempotency check *after* taking the lock: if a copy of this request was in flight,
  // we waited for it above, and now see its committed entry instead of debiting again.
  const existing = await findEntry(client, m.transactionId);
  if (existing) return replayOrConflict(existing, m);

  if (m.currency !== account.currency) {
    throw new WalletError(
      'CURRENCY_MISMATCH',
      400,
      `Account ${m.playerId} is in ${account.currency}, request is in ${m.currency}`,
    );
  }

  const balance = fromDb(account.balance, account.currency).amount;
  const signedAmount = signed(m);
  const balanceAfter = balance + signedAmount;
  if (balanceAfter < 0) {
    // Nothing is written: the transaction rolls back and the request can be retried later.
    throw new WalletError('INSUFFICIENT_FUNDS', 422, `Balance ${balance} is less than ${m.amount}`);
  }

  await client.query(
    `INSERT INTO ledger_entries
       (player_id, transaction_id, round_id, type, amount, currency, balance_after)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [m.playerId, m.transactionId, m.roundId, m.type, signedAmount, m.currency, balanceAfter],
  );
  await client.query('UPDATE accounts SET balance = $2 WHERE player_id = $1', [
    m.playerId,
    balanceAfter,
  ]);

  return { transactionId: m.transactionId, playerId: m.playerId, balance: money(balanceAfter, m.currency) };
}

// Same transactionId + same body → the original response (built from the stored entry).
// Same transactionId + anything different → 409: the caller reused an ID for another operation.
function replayOrConflict(entry: EntryRow, m: Movement): OperationResponse {
  const same =
    entry.type === m.type &&
    entry.player_id === m.playerId &&
    entry.round_id === m.roundId &&
    entry.amount === String(signed(m)) &&
    entry.currency === m.currency;
  if (!same) {
    throw new WalletError(
      'IDEMPOTENCY_CONFLICT',
      409,
      `Transaction ${m.transactionId} was already used for a different request`,
    );
  }
  return {
    transactionId: entry.transaction_id,
    playerId: entry.player_id,
    balance: fromDb(entry.balance_after, entry.currency),
  };
}

function signed(m: Movement): number {
  return m.type === 'debit' ? -m.amount : m.amount;
}

async function findEntry(db: pg.Pool | pg.PoolClient, transactionId: string) {
  const { rows } = await db.query<EntryRow>(
    `SELECT transaction_id, player_id, round_id, type, amount, currency, balance_after
       FROM ledger_entries WHERE transaction_id = $1`,
    [transactionId],
  );
  return rows[0];
}

async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); // keep the original error if the connection died
    throw err;
  } finally {
    client.release();
  }
}

function isDuplicateTransactionId(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === 'ledger_entries_transaction_id_key';
}

function playerNotFound(playerId: string) {
  return new WalletError('PLAYER_NOT_FOUND', 404, `Player ${playerId} not found`);
}
