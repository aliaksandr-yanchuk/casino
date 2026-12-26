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
  type RollbackRequest,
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

// One request type per ledger entry type. A rollback carries no amount or currency:
// it takes them from the debit it reverses.
type Movement =
  | ({ type: 'deposit'; playerId: string } & DepositRequest)
  | ({ type: 'debit' } & DebitRequest)
  | ({ type: 'credit' } & CreditRequest)
  | ({ type: 'rollback' } & RollbackRequest);

interface EntryRow {
  transaction_id: string;
  player_id: string;
  round_id: string | null;
  type: string;
  amount: string; // pg returns BIGINT as a string
  currency: string;
  balance_after: string;
  original_transaction_id: string | null;
}

interface Account {
  balance: number;
  currency: string;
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
  return applyMovement(pool, { type: 'deposit', playerId, ...req });
}

export function debit(pool: pg.Pool, req: DebitRequest) {
  return applyMovement(pool, { type: 'debit', ...req });
}

export function credit(pool: pg.Pool, req: CreditRequest) {
  return applyMovement(pool, { type: 'credit', ...req });
}

export function rollback(pool: pg.Pool, req: RollbackRequest) {
  return applyMovement(pool, { type: 'rollback', ...req });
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
  // Rounds belong to one player, so this lock also makes the round checks below race-free.
  const { rows } = await client.query<{ balance: string; currency: string }>(
    'SELECT balance, currency FROM accounts WHERE player_id = $1 FOR UPDATE',
    [m.playerId],
  );
  const row = rows[0];
  if (!row) throw playerNotFound(m.playerId);
  const account = { balance: fromDb(row.balance, row.currency).amount, currency: row.currency };

  // Idempotency check *after* taking the lock: if a copy of this request was in flight,
  // we waited for it above, and now see its committed entry instead of applying it again.
  const existing = await findEntry(client, m.transactionId);
  if (existing) return replayOrConflict(existing, m);

  const amount = await decide(client, m, account); // signed; throws if a rule rejects it
  const balanceAfter = account.balance + amount;
  if (balanceAfter < 0) {
    // Nothing is written: the transaction rolls back and the request can be retried later.
    throw new WalletError('INSUFFICIENT_FUNDS', 422, `Balance ${account.balance} is less than ${-amount}`);
  }

  await client.query(
    // The outbox row makes publisher.ts tell other services about this entry.
    `WITH entry AS (
       INSERT INTO ledger_entries
         (player_id, transaction_id, round_id, type, amount, currency, balance_after, original_transaction_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id
     )
     INSERT INTO outbox (entry_id) SELECT id FROM entry`,
    [
      m.playerId,
      m.transactionId,
      roundIdOf(m),
      m.type,
      amount,
      account.currency,
      balanceAfter,
      m.type === 'rollback' ? m.originalTransactionId : null,
    ],
  );
  await client.query('UPDATE accounts SET balance = $2 WHERE player_id = $1', [m.playerId, balanceAfter]);

  return { transactionId: m.transactionId, playerId: m.playerId, balance: money(balanceAfter, account.currency) };
}

// Applies the round rules for each movement type and returns the signed amount to book.
async function decide(client: pg.PoolClient, m: Movement, account: Account): Promise<number> {
  switch (m.type) {
    case 'deposit':
      checkCurrency(m.currency, account, m.playerId);
      return m.amount;

    case 'debit': {
      checkCurrency(m.currency, account, m.playerId);
      // Rule 5: a rollback for this debit arrived first (the game server gave up on it).
      // The debit is late and must not take money for a round that was cancelled.
      if (await rollbackExistsFor(client, m.transactionId)) {
        throw new WalletError('TRANSACTION_ROLLED_BACK', 409, `Transaction ${m.transactionId} was rolled back`);
      }
      const round = await roundState(client, m.playerId, m.roundId);
      if (round.rolledBack) throw roundRolledBack(m.roundId);
      if (round.credited) throw roundClosed(m.roundId);
      if (round.debit) {
        throw new WalletError('ROUND_ALREADY_DEBITED', 409, `Round ${m.roundId} already has a debit`);
      }
      return -m.amount;
    }

    case 'credit': {
      // Rule 6: a credit pays out a round that is open: debited, not yet credited or rolled back.
      checkCurrency(m.currency, account, m.playerId);
      const round = await roundState(client, m.playerId, m.roundId);
      if (round.rolledBack) throw roundRolledBack(m.roundId);
      if (round.credited) throw roundClosed(m.roundId);
      if (!round.debit) {
        throw new WalletError('ROUND_NOT_FOUND', 404, `Round ${m.roundId} has no debit`);
      }
      return m.amount;
    }

    case 'rollback': {
      const original = await findEntry(client, m.originalTransactionId);
      // Rule 4: only a debit of this player and round can be reversed, never a credit.
      if (original && (original.type !== 'debit' || original.player_id !== m.playerId || original.round_id !== m.roundId)) {
        throw rollbackNotAllowed(`${m.originalTransactionId} is not a debit of player ${m.playerId} in round ${m.roundId}`);
      }
      const round = await roundState(client, m.playerId, m.roundId);
      if (round.rolledBack) throw roundRolledBack(m.roundId); // rule 4: only once
      // Refunding the bet after the win was paid would give the player money for nothing.
      if (round.credited) throw roundClosed(m.roundId);
      if (!original && round.debit) {
        // Recording this would close the round and the real debit would never be refunded.
        throw rollbackNotAllowed(`Round ${m.roundId} was debited by ${round.debit.transaction_id}, not ${m.originalTransactionId}`);
      }
      // Rule 5: debit not seen yet → book a 0-amount rollback. It marks the debit as cancelled,
      // so if the debit arrives later it is rejected (see the 'debit' case above).
      return original ? -Number(original.amount) : 0;
    }
  }
}

async function roundState(client: pg.PoolClient, playerId: string, roundId: string) {
  const { rows } = await client.query<EntryRow>(
    'SELECT * FROM ledger_entries WHERE player_id = $1 AND round_id = $2',
    [playerId, roundId],
  );
  return {
    debit: rows.find((e) => e.type === 'debit'),
    credited: rows.some((e) => e.type === 'credit'),
    rolledBack: rows.some((e) => e.type === 'rollback'),
  };
}

async function rollbackExistsFor(client: pg.PoolClient, transactionId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    "SELECT 1 FROM ledger_entries WHERE type = 'rollback' AND original_transaction_id = $1",
    [transactionId],
  );
  return rowCount !== 0;
}

// Same transactionId + same body → the original response (built from the stored entry).
// Same transactionId + anything different → 409: the caller reused an ID for another operation.
function replayOrConflict(entry: EntryRow, m: Movement): OperationResponse {
  const same =
    entry.type === m.type &&
    entry.player_id === m.playerId &&
    entry.round_id === roundIdOf(m) &&
    (m.type === 'rollback'
      ? entry.original_transaction_id === m.originalTransactionId
      : entry.amount === String(m.type === 'debit' ? -m.amount : m.amount) && entry.currency === m.currency);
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

function roundIdOf(m: Movement): string | null {
  return m.type === 'deposit' ? null : m.roundId;
}

function checkCurrency(currency: string, account: Account, playerId: string): void {
  if (currency !== account.currency) {
    throw new WalletError(
      'CURRENCY_MISMATCH',
      400,
      `Account ${playerId} is in ${account.currency}, request is in ${currency}`,
    );
  }
}

async function findEntry(db: pg.Pool | pg.PoolClient, transactionId: string) {
  const { rows } = await db.query<EntryRow>('SELECT * FROM ledger_entries WHERE transaction_id = $1', [
    transactionId,
  ]);
  return rows[0];
}

export async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let clean = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    clean = true;
    return result;
  } catch (err) {
    // A rule said no: the connection is fine, so end the transaction and keep it.
    if (err instanceof WalletError) clean = await client.query('ROLLBACK').then(() => true, () => false);
    throw err;
  } finally {
    // After anything else, e.g. a timeout, the transaction may still be open. Close the connection:
    // Postgres then rolls back, and no other request can end up inside this transaction.
    client.release(!clean);
  }
}

function isDuplicateTransactionId(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === 'ledger_entries_transaction_id_key';
}

function playerNotFound(playerId: string) {
  return new WalletError('PLAYER_NOT_FOUND', 404, `Player ${playerId} not found`);
}

function roundClosed(roundId: string) {
  return new WalletError('ROUND_CLOSED', 409, `Round ${roundId} is already closed by a credit`);
}

function roundRolledBack(roundId: string) {
  return new WalletError('ROUND_ROLLED_BACK', 409, `Round ${roundId} was rolled back`);
}

function rollbackNotAllowed(message: string) {
  return new WalletError('ROLLBACK_NOT_ALLOWED', 409, message);
}
