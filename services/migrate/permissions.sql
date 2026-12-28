-- What each service may do in the database. This file is the whole truth: it first takes everything away.
-- Nobody here can create or change tables; only the owner, who runs the migrations, can.
REVOKE ALL ON ALL TABLES IN SCHEMA public, game, reporting FROM wallet_app, game_app, reporting_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, game, reporting FROM wallet_app, game_app, reporting_app;
REVOKE ALL ON SCHEMA public, game, reporting FROM wallet_app, game_app, reporting_app;

-- The ledger can only grow. Its triggers say the same, but this also holds if someone drops a trigger.
GRANT SELECT, INSERT ON ledger_entries TO wallet_app;
GRANT USAGE ON SEQUENCE ledger_entries_id_seq TO wallet_app;
GRANT SELECT, INSERT, UPDATE (balance) ON accounts TO wallet_app;
GRANT SELECT, INSERT, UPDATE (sent_at) ON outbox TO wallet_app;

GRANT USAGE ON SCHEMA game TO game_app;
GRANT SELECT, INSERT, UPDATE ON game.rounds TO game_app;

GRANT USAGE ON SCHEMA reporting TO reporting_app;
GRANT SELECT, INSERT ON reporting.handled_events TO reporting_app;
GRANT SELECT, INSERT, UPDATE ON reporting.player_totals TO reporting_app;
