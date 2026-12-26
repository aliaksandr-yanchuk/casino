-- Its own schema: the game server never touches the wallet's tables, and the wallet never these.
CREATE SCHEMA game;

-- Every round is saved before each step, so that after a crash recovery.ts can finish it.
-- The transaction IDs are fixed from the start: repeating a wallet call is then always safe.
CREATE TABLE game.rounds (
  round_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id      text NOT NULL,
  currency       char(3) NOT NULL,
  bet            bigint NOT NULL CHECK (bet > 0),
  win            bigint CHECK (win >= 0),               -- saved before it is paid
  status         text NOT NULL DEFAULT 'debiting'
    CHECK (status IN ('debiting', 'crediting', 'rolling_back', 'completed', 'rolled_back', 'rejected')),
  debit_tx_id    uuid NOT NULL DEFAULT gen_random_uuid(),
  credit_tx_id   uuid NOT NULL DEFAULT gen_random_uuid(),
  rollback_tx_id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((win IS NOT NULL) = (status IN ('crediting', 'completed')))
);

CREATE INDEX rounds_unfinished_idx ON game.rounds (updated_at)
  WHERE status IN ('debiting', 'crediting', 'rolling_back');
CREATE INDEX rounds_player_id_idx ON game.rounds (player_id);
