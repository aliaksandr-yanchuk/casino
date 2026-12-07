CREATE TABLE accounts (
  player_id  text PRIMARY KEY,
  currency   char(3) NOT NULL,
  -- Cached balance: always equal to SUM(ledger_entries.amount) for the player,
  -- because both are written in the same transaction.
  balance    bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id             bigserial PRIMARY KEY,
  player_id      text NOT NULL REFERENCES accounts (player_id),
  transaction_id text NOT NULL UNIQUE,
  round_id       text,                                -- NULL for deposits
  type           text NOT NULL CHECK (type IN ('deposit', 'debit', 'credit', 'rollback')),
  amount         bigint NOT NULL,                     -- signed: debits are negative
  currency       char(3) NOT NULL,
  balance_after  bigint NOT NULL,                     -- lets a retry get the original response back
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((type = 'debit') = (amount < 0) OR amount = 0)
);

CREATE INDEX ledger_entries_player_id_idx ON ledger_entries (player_id);
CREATE INDEX ledger_entries_round_id_idx ON ledger_entries (round_id);

-- The ledger is append-only: corrections are new entries, never edits.
CREATE FUNCTION ledger_entries_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only (% not allowed)', TG_OP;
END
$$;

CREATE TRIGGER ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_append_only();

CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_entries_append_only();
