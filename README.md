# Wallet sandbox

A small, fully fake online-casino backend for practising a **seamless wallet**: the service that
game servers call to debit bets and credit wins. Two TypeScript services, Postgres, and tracing:

- `services/wallet`: the wallet. An append-only ledger in Postgres, row locking, idempotent
  debit / credit / rollback, and switchable fault injection.
- `services/game`: a fake game server. It plays rounds and calls the wallet, retrying with the
  same transactionId and rolling back debits it could not confirm.
- `packages/shared`: Money helpers, zod schemas for the wallet API, and the OpenTelemetry setup.

No real money, operators or game providers.

## Run

Needs Docker, Node 26 (`nvm use`) and pnpm.

```sh
pnpm install
docker compose up -d --build      # postgres, jaeger, wallet :3001, game :3002
pnpm test                         # needs the postgres container running
```

Play a round:

```sh
curl -s -H 'content-type: application/json' localhost:3001/players/p1/deposit \
  -d '{"transactionId":"dep-1","amount":1000,"currency":"EUR"}'
curl -s -H 'content-type: application/json' localhost:3002/rounds \
  -d '{"playerId":"p1","bet":{"amount":100,"currency":"EUR"}}'
# → {"status":"completed","roundId":"…","bet":…,"win":…,"balance":…}
```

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
docker compose stop wallet game    # free ports 3001 / 3002
pnpm dev:wallet                    # restarts on save; traces still go to Jaeger on localhost
pnpm dev:game
```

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
