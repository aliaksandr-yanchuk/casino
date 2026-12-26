-- request_id: chosen by the player's app for each tap on "bet"; a retry sends the same one.
-- balance and error: the rest of the answer, so that a retry can get the original one.
ALTER TABLE game.rounds
  ADD COLUMN request_id text NOT NULL DEFAULT gen_random_uuid()::text, -- fills existing rounds
  ADD COLUMN balance bigint,
  ADD COLUMN error jsonb;
ALTER TABLE game.rounds ALTER COLUMN request_id DROP DEFAULT;

-- One round per tap, even when copies arrive at the same moment on different servers.
CREATE UNIQUE INDEX rounds_one_per_request ON game.rounds (player_id, request_id);
DROP INDEX game.rounds_player_id_idx; -- the new index also finds a player's rounds
