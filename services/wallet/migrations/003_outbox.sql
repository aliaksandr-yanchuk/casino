-- One row per ledger entry, written in the same transaction: an event exists if and only if the money
-- moved. It only points to the entry, because entries never change. Older entries get no event.
CREATE TABLE outbox (
  entry_id bigint PRIMARY KEY REFERENCES ledger_entries (id),
  sent_at  timestamptz                                 -- NULL = not sent yet
);
CREATE INDEX outbox_unsent_idx ON outbox (entry_id) WHERE sent_at IS NULL;
