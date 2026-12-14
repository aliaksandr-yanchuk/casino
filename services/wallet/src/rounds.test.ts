import { afterAll, describe, expect, it } from 'vitest';
import {
  closeTestApp,
  expectError,
  ledgerState,
  moneyBody,
  newFundedPlayer,
  newId,
  post,
  rollbackBody,
} from './test-helpers.ts';

afterAll(closeTestApp);

// A player with 1000 and one open round with a debit of 100 (balance 900).
async function openRound() {
  const playerId = await newFundedPlayer(1000);
  const roundId = newId('round');
  const debit = moneyBody(playerId, 100, roundId);
  expect((await post('/debit', debit)).statusCode).toBe(200);
  return { playerId, roundId, debit };
}

describe('rule 4: rollback reverses a debit only, and only once', () => {
  it('refunds the debit; a retry replays; a second rollback is rejected', async () => {
    const { playerId, roundId, debit } = await openRound();
    const body = rollbackBody(playerId, roundId, debit.transactionId);

    const first = await post('/rollback', body);
    expect(first.statusCode).toBe(200);
    expect(first.json().balance).toEqual({ amount: 1000, currency: 'EUR' });

    const retry = await post('/rollback', body); // same transactionId → rule 1 replay
    expect(retry.json()).toEqual(first.json());

    const second = await post('/rollback', rollbackBody(playerId, roundId, debit.transactionId));
    expectError(second, 409, 'ROUND_ROLLED_BACK');
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 3 });
  });

  it('refuses to roll back a credit', async () => {
    const { playerId, roundId } = await openRound();
    const credit = moneyBody(playerId, 300, roundId);
    await post('/credit', credit);

    const res = await post('/rollback', rollbackBody(playerId, roundId, credit.transactionId));
    expectError(res, 409, 'ROLLBACK_NOT_ALLOWED');
    expect(await ledgerState(playerId)).toEqual({ balance: 1200, entries: 3 });
  });

  it('refuses to roll back a debit once the round is closed by a credit', async () => {
    const { playerId, roundId, debit } = await openRound();
    await post('/credit', moneyBody(playerId, 0, roundId));

    const res = await post('/rollback', rollbackBody(playerId, roundId, debit.transactionId));
    expectError(res, 409, 'ROUND_CLOSED');
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 3 });
  });

  it('refuses a rollback whose player or round does not match the debit', async () => {
    const { playerId, roundId, debit } = await openRound();
    const otherPlayer = await newFundedPlayer(1000);

    expectError(
      await post('/rollback', rollbackBody(playerId, newId('round'), debit.transactionId)),
      409,
      'ROLLBACK_NOT_ALLOWED',
    );
    expectError(
      await post('/rollback', rollbackBody(otherPlayer, roundId, debit.transactionId)),
      409,
      'ROLLBACK_NOT_ALLOWED',
    );
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
    expect(await ledgerState(otherPlayer)).toEqual({ balance: 1000, entries: 1 });
  });

  it('refuses a rollback for an unseen debit when the round already has a different debit', async () => {
    const { playerId, roundId } = await openRound();
    const res = await post('/rollback', rollbackBody(playerId, roundId, newId('tx')));
    expectError(res, 409, 'ROLLBACK_NOT_ALLOWED');
  });

  it('returns 404 for a rollback for an unknown player', async () => {
    const res = await post('/rollback', rollbackBody(newId('nobody'), newId('round'), newId('tx')));
    expectError(res, 404, 'PLAYER_NOT_FOUND');
  });
});

describe('rule 5: rollback before the debit', () => {
  it('records the rollback, then rejects the late debit and any credit for the round', async () => {
    const playerId = await newFundedPlayer(1000);
    const roundId = newId('round');
    const debit = moneyBody(playerId, 100, roundId); // never sent before the rollback

    const rb = await post('/rollback', rollbackBody(playerId, roundId, debit.transactionId));
    expect(rb.statusCode).toBe(200);
    expect(rb.json().balance.amount).toBe(1000); // nothing to refund

    expectError(await post('/debit', debit), 409, 'TRANSACTION_ROLLED_BACK');
    expectError(await post('/credit', moneyBody(playerId, 500, roundId)), 409, 'ROUND_ROLLED_BACK');
    // deposit + the 0-amount rollback marker; the late debit and the credit wrote nothing
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 2 });
  });

  it('ends with the balance restored whichever of debit and rollback arrives first', async () => {
    const playerId = await newFundedPlayer(1000);

    for (let i = 0; i < 20; i++) {
      const roundId = newId('round');
      const debit = moneyBody(playerId, 100, roundId);
      const [d, rb] = await Promise.all([
        post('/debit', debit),
        post('/rollback', rollbackBody(playerId, roundId, debit.transactionId)),
      ]);
      // Debit first → debit 200, rollback refunds it. Rollback first → marker, debit rejected.
      expect(rb.statusCode).toBe(200);
      if (d.statusCode !== 200) expectError(d, 409, 'TRANSACTION_ROLLED_BACK');
    }
    expect((await ledgerState(playerId)).balance).toBe(1000);
  });
});

describe('rule 6: credit needs an open round', () => {
  it('rejects a credit for a round with no debit', async () => {
    const playerId = await newFundedPlayer(1000);
    expectError(await post('/credit', moneyBody(playerId, 500)), 404, 'ROUND_NOT_FOUND');
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 1 });
  });

  it('rejects a second credit for a closed round', async () => {
    const { playerId, roundId } = await openRound();
    expect((await post('/credit', moneyBody(playerId, 300, roundId))).statusCode).toBe(200);
    expectError(await post('/credit', moneyBody(playerId, 300, roundId)), 409, 'ROUND_CLOSED');
    expect(await ledgerState(playerId)).toEqual({ balance: 1200, entries: 3 });
  });

  it('rejects a credit for a rolled-back round', async () => {
    const { playerId, roundId, debit } = await openRound();
    await post('/rollback', rollbackBody(playerId, roundId, debit.transactionId));
    expectError(await post('/credit', moneyBody(playerId, 300, roundId)), 409, 'ROUND_ROLLED_BACK');
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 3 });
  });

  it('rejects a second debit in the same round', async () => {
    const { playerId, roundId } = await openRound();
    expectError(await post('/debit', moneyBody(playerId, 100, roundId)), 409, 'ROUND_ALREADY_DEBITED');
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
  });
});
