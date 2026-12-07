# Wallet sandbox: seamless-wallet microservices practice

## Context

I'm a backend engineer (Node.js/TypeScript, Java, Python) preparing to join an iGaming company as a tech lead for TypeScript microservices. I want a small, realistic sandbox that practices the core of an online-casino platform: a **seamless wallet** that game servers call to debit and credit player money. This is a learning project, fully fake: no real gambling sites, operators or game-provider APIs, and no real money.

Keep it small and readable. I'd rather have 2 services done properly than 6 half-done.

## How to work with me

- Start by proposing a short plan for milestone 1 and the folder layout. Wait for my OK before writing code.
- Work one milestone at a time. At the end of each, stop, show how to run it, and summarize what was built in a few lines.
- Prefer plain, explicit code over clever abstractions. Comment only where the money logic is non-obvious (idempotency, locking, rollback).
- If a decision isn't covered here, pick the simplest option and tell me what you picked.
- Commit after each milestone with a clear message.

## Stack (fixed)

- Current Node.js LTS, TypeScript (strict), **pnpm workspaces** (no Nx, no Turborepo)
- HTTP: Fastify. Validation: zod
- Postgres via docker compose; `pg` with plain SQL and plain SQL migration files (no ORM)
- Tests: Vitest, running against the real Postgres from docker compose
- Observability: OpenTelemetry Node SDK with auto-instrumentation, exporting OTLP to Jaeger (all-in-one) in docker compose
- Out of scope: Kubernetes, service mesh, message brokers, auth, a frontend, CI pipelines

## Layout

```
packages/shared      types, zod schemas, Money helpers (integer minor units + currency)
services/wallet      the wallet service
services/game        fake game server (RGS) that plays rounds and calls the wallet
scripts/             load test, chaos test, reconciliation check
docker-compose.yml   postgres, jaeger, both services
```

## Domain rules

### Money
- Amounts are integers in minor units (cents) with a currency on every entry. Never floats.
- One currency per player account is fine.

### Ledger
- `accounts` (player_id, currency, cached balance) and `ledger_entries` (append-only: id, player_id, transaction_id UNIQUE, round_id, type: deposit | debit | credit | rollback, amount, currency, created_at).
- Entries are never updated or deleted. The balance is the sum of entries; the cached balance is updated in the same DB transaction and must always equal that sum.
- Concurrent requests for one player must not overdraw: lock the account row (`SELECT ... FOR UPDATE`) inside the transaction.

### Wallet API
- `GET /players/:playerId/balance`
- `POST /debit` { transactionId, roundId, playerId, amount, currency }
- `POST /credit` { transactionId, roundId, playerId, amount, currency } (amount may be 0 for a lost round; closes the round)
- `POST /rollback` { transactionId, originalTransactionId, roundId, playerId }
- `POST /players/:playerId/deposit` for test setup only
- Every response includes the balance after the operation.

### Idempotency and edge cases (the point of this project)
1. Same transactionId + same body → return the original response; no new ledger entry.
2. Same transactionId + different body → 409 conflict.
3. Debit with insufficient funds → clear error code (e.g. `INSUFFICIENT_FUNDS`), no entry.
4. Rollback reverses a debit only (never a credit), and only once.
5. Rollback for a debit the wallet has never seen → record it anyway; if that debit arrives later, reject it. (Game servers send rollbacks after timeouts, so the debit can arrive late.)
6. Credit for a round with no debit, or for a closed or rolled-back round → reject.

### Fake game server
- `POST /rounds` { playerId, bet } → new roundId, debit, random outcome, credit (win or 0).
- On a debit timeout or 5xx: retry with the **same** transactionId, up to 3 times with backoff. If it still fails: send a rollback, retrying it until it succeeds.
- Credits are retried until they succeed (never rolled back).

### Fault injection (wallet, controlled by env vars)
- `FAULT_ERROR_RATE`: return 500 before doing anything
- `FAULT_DELAY_MS`: slow responses so the game server times out
- `FAULT_LOST_RESPONSE_RATE`: commit the transaction, then drop the response (the most important case: the retry must not debit twice)

### Observability
- One trace per round, from the game server through the wallet to Postgres, visible in Jaeger.
- Structured JSON logs that include the trace ID, transactionId and roundId.

## Milestones

1. **Skeleton**: pnpm workspace, shared package, docker compose with Postgres and Jaeger, both services answering `/health`.
2. **Wallet core**: migrations, deposit, debit, credit, balance, ledger + row locking. Tests for rules 1–3 and a concurrency test: balance 1000, 50 parallel debits of 100 → exactly 10 succeed, balance never negative.
3. **Rollback and edge cases**: rules 4–6 with tests.
4. **Game server**: rounds, retries, rollback-on-failure; fault injection in the wallet; tests for a lost response with no double debit.
5. **Tracing and logs**: OpenTelemetry in both services; README explains how to find one round's trace in Jaeger.
6. **Chaos and reconciliation**: a script that runs load (e.g. 20 players, 2,000 rounds) with faults on and kills/restarts the wallet container midway; then a reconciliation script checks (a) cached balance = sum of ledger for every player, (b) no transactionId debited twice, (c) every round is closed or rolled back, and lists any exceptions. Print success rate and p95 latency of wallet calls against a target of 99.9% under 300 ms.

## Done when

- `docker compose up` plus one command runs everything; `pnpm test` passes.
- The chaos run ends with reconciliation reporting zero mismatches.
- README has: how to run, the API, the edge-case rules, and a short "what this demonstrates" section I can use when explaining it to a team.
