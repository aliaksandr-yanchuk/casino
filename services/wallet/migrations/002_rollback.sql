-- Rollbacks point at the debit they reverse (or, for rule 5, at a debit not seen yet).
ALTER TABLE ledger_entries ADD COLUMN original_transaction_id text;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_original_only_on_rollback
  CHECK ((type = 'rollback') = (original_transaction_id IS NOT NULL));

-- Backstops behind the checks in ledger.ts (which return clear error codes):
-- a debit is rolled back at most once,
CREATE UNIQUE INDEX ledger_entries_one_rollback_per_debit
  ON ledger_entries (original_transaction_id) WHERE type = 'rollback';
-- a round has one debit,
CREATE UNIQUE INDEX ledger_entries_one_debit_per_round
  ON ledger_entries (player_id, round_id) WHERE type = 'debit';
-- and a round ends once: by a credit or by a rollback, never both.
CREATE UNIQUE INDEX ledger_entries_round_ends_once
  ON ledger_entries (player_id, round_id) WHERE type IN ('credit', 'rollback');
