# Wallet sandbox

A small, fully fake online-casino backend for practising a **seamless wallet**: the service that
game servers call to debit bets and credit wins. Three TypeScript services, Postgres, a
local SQS queue, and tracing:

- `services/wallet`: the wallet. An append-only ledger in Postgres, row locking, idempotent
  debit / credit / rollback, and switchable fault injection.
- `services/game`: a fake game server. It plays rounds and calls the wallet, retrying with the
  same transactionId and rolling back debits it could not confirm. Rounds are saved in Postgres, so
  a crash does not lose them.
- `services/reporting`: counts bets, refunds and wins per player from the wallet's events.
- `services/migrate`: runs once before the others, then ends. It creates the tables, and a database login with
  few rights for each service.
- `packages/shared`: Money helpers, zod schemas for the wallet API, database helpers, and the
  OpenTelemetry setup.

No real money, operators or game providers.

## Run

Needs Docker, Node 26 (`nvm use`) and pnpm.

```sh
pnpm install
docker compose up -d --build      # everything: wallet :3001, game :3002, reporting, …
pnpm chaos                        # load + faults + killing every service + reconciliation, about 90 s
pnpm test                         # needs the postgres and queue containers; recreates its own database
```

Play a round:

```sh
curl -s -H 'content-type: application/json' localhost:3001/players/p1/deposit \
  -d '{"transactionId":"dep-1","amount":1000,"currency":"EUR"}'
curl -s -H 'content-type: application/json' localhost:3002/rounds \
  -d '{"requestId":"tap-1","playerId":"p1","bet":{"amount":100,"currency":"EUR"}}'
# → {"status":"completed","roundId":"…","bet":…,"win":…,"balance":…}
```

Send the second command again and you get the same round. Use a new `requestId` for a new bet.

Amounts are integers in minor units (cents).

### Fault injection

The wallet misbehaves on purpose when these are set (only on `/debit`, `/credit`, `/rollback`):

| Variable | Effect |
|---|---|
| `FAULT_ERROR_RATE` (0–1) | answer 500 before doing anything |
| `FAULT_DELAY_MS` | wait a random 0..N ms, then process anyway, even if the caller timed out (the game's timeout is 1000 ms) |
| `FAULT_LOST_RESPONSE_RATE` (0–1) | commit, then drop the connection instead of answering |

```sh
FAULT_ERROR_RATE=0.2 FAULT_LOST_RESPONSE_RATE=0.2 FAULT_DELAY_MS=1500 docker compose up -d wallet
docker compose logs -f game | grep retrying    # watch the game server retry
docker compose up -d wallet                    # back to no faults
```

### Local development

```sh
docker compose stop wallet game reporting    # free ports 3001 / 3002
pnpm dev:wallet                    # restarts on save; traces still go to Jaeger on localhost
pnpm dev:game
pnpm dev:reporting
docker compose up --build migrate  # after adding a migration
```

## Wallet API

| Request | Body |
|---|---|
| `GET /players/:playerId/balance` | |
| `POST /players/:playerId/deposit` (test setup only) | `transactionId, amount, currency` |
| `POST /debit` | `transactionId, roundId, playerId, amount, currency` |
| `POST /credit` (amount 0 = lost round) | `transactionId, roundId, playerId, amount, currency` |
| `POST /rollback` | `transactionId, originalTransactionId, roundId, playerId` |

Success is `200` with the balance after the operation:
`{ transactionId, playerId, balance: { amount, currency } }` (no `transactionId` on the balance
request). Errors are `{ error: { code, message } }`:

| Status | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `CURRENCY_MISMATCH` |
| 404 | `PLAYER_NOT_FOUND`, `ROUND_NOT_FOUND` |
| 409 | `IDEMPOTENCY_CONFLICT`, `ROUND_CLOSED`, `ROUND_ROLLED_BACK`, `ROUND_ALREADY_DEBITED`, `TRANSACTION_ROLLED_BACK`, `ROLLBACK_NOT_ALLOWED` |
| 422 | `INSUFFICIENT_FUNDS` |

A 4xx is a final answer. After a timeout, a dropped connection or a 5xx the outcome is unknown:
retry with the **same** transactionId.

## Game API

`POST /rounds` with `requestId, playerId, bet: { amount, currency }`. The player's app creates one
`requestId` per tap on "bet", and sends the same one again if it gets no answer.

| Answer | Meaning |
|---|---|
| `200` | the result: `completed`, `rejected` (e.g. `INSUFFICIENT_FUNDS`) or `rolled_back` (bet refunded). A repeated request gets the original result |
| `202` `pending` | the round is still running or being recovered: ask again shortly |
| `400` `VALIDATION_ERROR` | e.g. no `requestId` |
| `409` `IDEMPOTENCY_CONFLICT` | this `requestId` was used for a different bet |
| `5xx`, or no answer | the outcome is unknown: ask again |

The app must remember the `requestId` until it has a result, even if it restarts. A rejection is final
for its `requestId`: after a deposit, the next tap is a new request.

## Edge-case rules

1. Same transactionId and same body: the original response again, no new ledger entry.
2. Same transactionId and a different body: `409 IDEMPOTENCY_CONFLICT`.
3. A debit above the balance: `INSUFFICIENT_FUNDS`, no entry.
4. A rollback reverses a debit, never a credit, and only once. It is refused after the credit.
5. A rollback for a debit the wallet has not seen is recorded with amount 0. If that debit arrives
   later, it is rejected.
6. A credit needs an open round: debited, and not yet credited or rolled back.

A round has exactly one debit and ends exactly once, with a credit or a rollback.

## If the game server crashes

The game server saves each round in `game.rounds`. The status is changed **before** the matching
wallet call, and the transactionIds are fixed when the round is created.

| Saved status | Recovery |
|---|---|
| `debiting` | rolls back: refunds the bet, or blocks a debit that arrives late |
| `crediting` | sends the same credit again. The win was saved with this status, so it is not drawn again |
| `rolling_back` | sends the same rollback again |
| `completed`, `rolled_back`, `rejected` | nothing: the round is finished |

Every 2 seconds, each game server looks for unfinished rounds unchanged for 10 seconds
(`services/game/src/recovery.ts`). If such a round is in fact still running, the status decides: a
round is paid only if it is still `debiting` when the debit is confirmed.

The player gets no answer from the crashed server, but asking again with the same `requestId` returns
the result as soon as the round is recovered.

## If the database dies or goes silent

A dead database closes its connections, so requests fail at once. A silent one keeps them open and
never answers. Every request therefore has a time limit (`dbLimits` in `packages/shared/src/db.ts`):
2 seconds to get a connection and 2 seconds per query, or 3 if Postgres doesn't even report the timeout.

A timeout is an unknown outcome, like any 5xx: the caller retries with the same ID. The wallet closes
that connection instead of reusing it, because its transaction may still be open.

Both services have two checks:

| | Says | Use |
|---|---|---|
| `GET /health` | the process is alive | deciding whether to restart it |
| `GET /ready` | its database answers too, otherwise `503` | scripts and alarms |

## Events and reporting

```
wallet: ledger entry + balance + outbox row   (one transaction)
  └ publisher ──> SQS queue ──> reporting ──> reporting.player_totals
                     └ after 5 failed attempts ──> dead-letter queue
```

- **An event exists if and only if the money moved**, because the outbox row is written in the ledger's
  transaction. The publisher, a loop inside the wallet, sends it afterwards. Bets don't wait for the
  queue, and continue when it is down.
- **Events can arrive twice and in any order.** If the wallet can't tell whether the queue got an event,
  it sends it again. Reporting saves the transactionId together with the new totals, so a duplicate
  changes nothing, and it only adds up, so the order doesn't matter.
- **A failed message is never deleted.** It comes back after 10 seconds, and after 5 attempts it moves to
  the dead-letter queue. Reporting takes no messages while its own database is down, so an outage
  doesn't fill that queue with good messages.

The casino's result per player, in minor units:

```sh
docker compose exec postgres psql -U wallet -c \
  "SELECT *, bets - refunds - wins AS result FROM reporting.player_totals ORDER BY bets DESC LIMIT 10"
```

The local queue is ElasticMQ. It keeps messages in memory, so restarting its container loses the ones not
read yet. Money entries from before the outbox was added have no events.

## Who may do what in the database

The services share one database, but each has its own login and can reach only its own tables. The rules are in
[permissions.sql](services/migrate/permissions.sql):

| Login | May | May not, for example |
|---|---|---|
| `wallet_app` | read and add ledger lines, change balances, mark events as sent | change or delete a ledger line |
| `game_app` | read, add and update rounds | see the money tables |
| `reporting_app` | read, add and update its totals | see the ledger or the rounds |
| `wallet` (the owner) | everything. Used by `migrate` and the test scripts, never by a service | |

No service can create or change tables. The tests use the same logins, so a missing right makes a test fail.

## Load, chaos and reconciliation

`pnpm chaos` kills the wallet, kills Postgres, freezes Postgres for 5 seconds (`docker compose pause`),
and finally kills the game server and reporting while the queue is frozen. The wallet also injects faults.

```sh
pnpm load                         # 2,000 rounds, 20 players, no faults
pnpm chaos                        # the same with faults on; services are killed and Postgres is frozen, in turn
pnpm reconcile [playerPrefix]     # only the ledger checks
```

Reconciliation lists every exception and exits with code 1 if there are any:

- (a) cached balance = sum of the ledger, for every player
- (b) no transactionId debited twice
- (c) every round is closed or rolled back

`load` and `chaos` check only the players they created. Like a real app, they ask again until every tap
has a result. They then check that each tap gave exactly one round, and compare the wallet balances with
the saved rounds, and those with the answers players got. This catches a ledger that is consistent but
wrong. Finally they wait for reporting to catch up, and compare its totals with the ledger.
`docker compose down -v` gives a clean start, and deletes all data.

Example results on a laptop:

| | `pnpm load` | `pnpm chaos` |
|---|---|---|
| Rounds | 2,000 completed | 1,951 completed, 49 rolled back |
| Wallet calls answered in under 300 ms (target 99.9%) | 100% | 20% |
| p95 latency of wallet calls | 55 ms | 1,002 ms |
| Taps that had to ask again | 0 | 60 |
| Rounds per tap | exactly 1 | exactly 1 |
| Duplicate events, all ignored | 0 | 20 |
| Mismatches | 0 | 0 |

The chaos run misses the latency target by design: it injects delays of up to 1,200 ms, and the
game server gives up at 1,000 ms. The point is the last row.

## What this demonstrates

- **Retries are safe because of idempotency.** After a timeout nobody knows whether the money
  moved. Reusing the transactionId makes asking again harmless.
- **The ledger is the source of truth.** Entries are never edited. The balance is a cache, written
  in the same DB transaction and checked by reconciliation.
- **One row lock per player prevents overdrafts.** Different players never wait for each other.
- **Messages arrive late and out of order.** A rollback can overtake its debit, so the wallet
  remembers it.
- **Debits and credits fail differently.** An unconfirmed debit is rolled back. A credit is retried
  until it is confirmed, because a win must be paid.
- **Correct and fast are separate questions.** Under chaos the wallet is slow and often fails, and
  every cent still adds up.

- **A crash must not lose a round.** Each step is saved before it is sent, so another process can
  finish the round with the same transactionIds.
- **The same rule at every step.** App to game server, game server to wallet, and wallet to reporting:
  every message has an ID, and a repeated ID changes nothing.

Known limitation: there is no authentication, so anyone can bet for any player.

## Further reading

- [The wallet on AWS](docs/aws.md): design, failure cases, and what must change first
- [Terraform code](infra/README.md) for that design. Deployed twice to test it, with real database failovers: [results](docs/aws.md#results-on-aws)
- [Comparison with the AWS sportsbook sample](docs/aws-sample-comparison.md)
- [Speaker notes](docs/talk.md) for a 10-minute talk about this project

## Tracing and logs

Each round is **one trace** in Jaeger, from the game server's `POST /rounds` through every wallet
call (each retry is its own span) down to each Postgres statement:

```
game    POST /rounds                      casino.round_id, casino.player_id
game    └ wallet.debit                    casino.transaction_id, casino.attempts, casino.outcome
game       ├ POST            ✗ UND_ERR_SOCKET        ← attempt 1: response lost…
wallet     │  └ POST /debit  200                     ← …but the wallet committed:
wallet     │     ├ pg BEGIN / SELECT … FOR UPDATE / INSERT ledger_entries / UPDATE accounts
wallet     │     └ pg COMMIT
game       └ POST            200                     ← attempt 2, same transactionId
wallet        └ POST /debit  200                     ← replay: BEGIN, lookups, COMMIT, no INSERT
game    └ wallet.credit …
```

### Find one round's trace

1. Play a round (see above) and copy the `roundId` from the response.
2. Open http://localhost:16686, pick **Service** `game`, put `casino.round_id=<roundId>` in
   **Tags**, and press **Find Traces**.
3. Open the trace. Things worth looking at:
   - `wallet.debit` / `wallet.credit` / `wallet.rollback`: `casino.attempts` > 1 means retries.
     Each attempt is a child span.
   - A failed attempt (`error.type`) with a **successful** wallet span under it is a lost
     response: the money moved, and the next attempt is a replay.
   - The pg spans inside a wallet request are one DB transaction, holding the account row lock
     from `SELECT … FOR UPDATE` to `COMMIT`.

The same search from the command line (Jaeger's v3 API needs a time range):

```sh
curl -sG localhost:16686/api/v3/traces \
  --data-urlencode query.service_name=game \
  --data-urlencode 'query.attributes={"casino.round_id":"<roundId>"}' \
  --data-urlencode query.start_time_min=2026-01-01T00:00:00Z \
  --data-urlencode query.start_time_max=2030-01-01T00:00:00Z
```

### Logs

Both services write JSON logs (pino, via Fastify). Every line written during a request carries
`trace_id` and `span_id`, and lines about a round carry `roundId`, `playerId` and
`transactionId`. So one round's story across both services is one grep:

```sh
docker compose logs game wallet | grep <roundId>     # or: grep <trace_id>
```

### How it is wired

- `packages/shared/src/instrumentation.ts` starts the OpenTelemetry Node SDK with
  auto-instrumentation (http, fetch/undici, pg, pino). Services start with
  `node --import @casino/shared/instrumentation src/server.ts`, so it is loaded before the
  libraries it patches.
- Trace context crosses from game to wallet through the `traceparent` header that the fetch
  instrumentation adds.
- Export is configured with the standard `OTEL_SERVICE_NAME` / `OTEL_EXPORTER_OTLP_ENDPOINT`
  env vars (see `docker-compose.yml`).
- Our own code adds only the `casino.*` attributes, the `wallet.*` spans around retries, and the
  route names on HTTP spans.
- Tests run without tracing: the OpenTelemetry API is a no-op when no SDK is loaded.
