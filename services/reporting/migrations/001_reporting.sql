CREATE SCHEMA reporting;

-- Remembers every event that was counted, so that a duplicate changes nothing.
CREATE TABLE reporting.handled_events (
  transaction_id text PRIMARY KEY,
  handled_at     timestamptz NOT NULL DEFAULT now()
);

-- All amounts are positive minor units. The casino's result is bets - refunds - wins.
CREATE TABLE reporting.player_totals (
  player_id text NOT NULL,
  currency  char(3) NOT NULL,
  deposits  bigint NOT NULL,
  bets      bigint NOT NULL,
  refunds   bigint NOT NULL,
  wins      bigint NOT NULL,
  PRIMARY KEY (player_id, currency)
);
