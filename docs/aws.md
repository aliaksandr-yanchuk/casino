# The wallet on AWS: design

How the wallet sandbox could run on AWS, why each part was chosen, and what happens when parts fail.
The Terraform code is in [infra/](../infra/README.md). It ran on AWS twice, for
tests: see [the results](#results-on-aws).

**In short:** keep the money path simple and synchronous (containers and Postgres). Use events only
for work that happens after the money has moved.

## Architecture

```mermaid
flowchart LR
  provider[Game provider] -->|HTTPS, signed requests| waf[WAF + public load balancer]

  subgraph vpc[VPC, two or more availability zones]
    waf --> wallet[Wallet API + outbox publisher<br/>ECS Fargate, 2+ tasks]
    wallet -->|one transaction:<br/>ledger + balance + outbox| db[(Postgres<br/>RDS Multi-AZ)]
    reconcile[Reconciliation<br/>scheduled ECS task] -->|checks| db
  end

  wallet -->|unsent events| bus[EventBridge]
  bus --> q1[SQS + DLQ] --> bonus[Bonus]
  bus --> q2[SQS + DLQ] --> report[Reporting]
  bus --> q3[SQS + DLQ] --> fraud[Fraud checks]
```

In the sandbox we wrote the game server ourselves. In a real platform it usually belongs to an
external provider that calls the wallet over the internet, so the diagram shows it outside.
The sandbox has the outbox, the publisher and one consumer (reporting), connected by a local
SQS-compatible queue. EventBridge is added when a second consumer needs the same events.

## Decisions

| Decision | Why | Alternative, and when it would win |
|---|---|---|
| **Synchronous debit and credit** | The game needs a yes or no before the round continues | A queue suits work where nobody waits for the answer |
| **Postgres (RDS Multi-AZ)** | Ledger, balance and round rules change in one transaction, and constraints back up the code | DynamoDB, for very high or very uneven traffic. It can be safe too: see [the comparison](aws-sample-comparison.md#dynamodb-is-not-the-problem) |
| **ECS Fargate** | Runs our existing containers, keeps database connections open, no servers to manage | EKS if the company already runs Kubernetes. Lambda for spiky work, with RDS Proxy to protect the connection limit |
| **Outbox, then EventBridge and SQS** | An event exists if and only if the money moved. New consumers need no wallet change | Kafka if consumers need long replay or strict ordering at high volume |
| **Several wallet tasks** | The locks are in Postgres, not in memory, so any task can serve any player | None: a single task means downtime on every failure |

### Why an outbox

Committing to Postgres and then calling EventBridge leaves a gap: a crash between the two loses the
event. Instead, the wallet inserts an `outbox` row in the same transaction as the ledger entry, and
a publisher sends it and marks it as sent.

The publisher is a loop inside the wallet: one service less to run, and several wallets can publish at
once. Split it out if publishing starts to compete with bets for database connections, or if it must
scale or be deployed on its own.

- A crash after sending but before marking sends the event **twice**. Every consumer must therefore
  ignore an event ID it has already handled: the same idempotency rule as in the wallet.
- Events can arrive **out of order**. Consumers must not assume that a debit comes before its credit.
- The publisher must select rows by "not sent yet", not by "ID above the last one". IDs are assigned
  before commit, so a slow transaction can appear later with a lower ID and be skipped.

## What happens when something fails

| Failure | Effect | Why the money stays correct |
|---|---|---|
| A wallet task dies | Its open requests fail, and the caller retries on another task | Same transactionId: booked once or replayed |
| Database failover (15 seconds in our test; plan for one to two minutes) | New bets fail, and credits and rollbacks keep retrying | A Multi-AZ standby is synchronous, so committed entries survive |
| The response is lost after commit | The caller sees a timeout and retries | The wallet returns the stored result |
| EventBridge or a consumer is down | Bonuses and reports are late, bets are not affected | Unsent rows wait in the outbox, and messages wait in the queue |
| The game server dies during a round | The player gets no answer. The round is finished seconds later, and asking again returns its result | Each step is saved first, and recovery repeats it with the same transactionId |

## What must change before the code could run there

Found by reading our own code with AWS in mind.

| # | Today | Needed |
|---|---|---|
| 1 | A lost database connection used to crash the wallet, and a silent one blocked requests forever. **Fixed:** time limits, and a connection is closed after a timeout. `pnpm chaos` kills and freezes Postgres | Nothing more here. Confirmed with a real failover |
| 2 | `/health` used to fail when the database was down, which would make ECS replace every task during a failover. **Fixed:** `/health` means alive, `/ready` also checks the database | Use `/health` for the load balancer, and `/ready` for alarms |
| 3 | No authentication: anyone who can reach the wallet can move money. The Terraform code therefore lets in only one address range | Signed requests per provider, HTTPS, WAF, rate limits |
| 4 | `POST /deposit` is open, for test setup | Remove it. Deposits come from a payments service |
| 5 | Fault injection is switched on by environment variables | Refuse to start if they are set in production |
| 6 | The services used to change their tables at startup, all with the owner's login. **Fixed:** `migrate` runs before them, and each service has its own login with [few rights](../README.md#who-may-do-what-in-the-database). The wallet can't change or delete ledger lines | Nothing more here. Confirmed on AWS |
| 7 | Pending credits and rollbacks used to live only in the game server's memory. **Fixed:** rounds are saved and recovered | Nothing more here. The player's app must keep its `requestId` until it has a result |
| 8 | Reconciliation reports every open round and scans the full ledger | Ignore rounds younger than a few minutes, and check in time ranges |
| 9 | The database connection used to be unencrypted. **Fixed for AWS:** the database refuses connections without TLS, and the services check its certificate | Nothing more here |

### Two numbers to watch

- **Connections.** Each task opens up to 10. Two wallets, two game servers and one reporting task use 50, and a deploy
  that runs old and new tasks side by side uses 100. That must stay below the Postgres limit (200, checked by a test), with room
  for other services and for people. Each wallet's publisher uses one of its 10 connections.
- **Shutdown time.** ECS sends SIGTERM, waits 30 seconds by default, then kills the task. Our
  services finish open requests on SIGTERM. A credit still retrying after 30 seconds is cut off, and
  recovery in another game server task finishes it.

## Results on AWS

On 28 December 2026 we deployed the Terraform code twice to a test account in Tokyo, ran the same checks as
locally, and deleted everything each time. Load came from one laptop: 20 players, 60 bets at a time. The second
deployment had what we added after the first: a database login per service, and alarms for bets and events that
get stuck.

**No money was ever wrong.** All runs had 0 mismatches, and every bet became exactly one round.

### Failures: `pnpm chaos:aws`

A steady stream of bets, while we stop both wallets, force a database failover, then stop both game servers and
reporting.

| | First deployment | Second deployment |
|---|---|---|
| Bets → rounds | 6,544 → 6,544 | 6,479 → 6,479 |
| Longest time without a database | 15 s | 14.8 s |
| Wallet calls answered in under 300 ms (target 99.9%) | 97.59%, **missed** | 94.50%, **missed** |
| Taps that had to ask again | 122 | 120 |
| **Mismatches** | **0** | **0** |

ECS replaced no services during the failover, because the load balancer checks `/health` and not `/ready`. In
the second run one event arrived twice, and reporting ignored it.

### Speed: `pnpm load:aws`

2,000 bets as fast as possible, on two wallets and two game servers:

| CPU per container | Runs | Calls under 300 ms (target 99.9%) | p95 | Time for all bets | Busiest minute, wallet / game |
|---|---|---|---|---|---|
| 0.5 | 4 | 94.35% to 96.47%, **missed** | 284 to 305 ms | 13.9 to 15.7 s | 99% / 96% CPU |
| 1 | 3 | 98.20%, 99.33% and 99.95%, **met once** | 192 to 231 ms | 9.7 to 10.5 s | 45% / 45% CPU |

The CPU column covers the second deployment only. So half a CPU was too small for this burst. One CPU is clearly
better, but does not meet the target reliably. We have not found the cause of the remaining slow calls. The database was not the limit (CPU under 25%).

The Terraform code still uses half a CPU, which is enough for testing. One CPU for wallet and game costs about
$0.10 per hour more, and a deploy that replaces all services at once needs 9 vCPUs, above the 6 our new account had.

### Alarms

| What we did | Alarm | Fired after | The bets |
|---|---|---|---|
| Switched off both wallets, then sent 5 bets | Bets that stay open | about 4 minutes | All 5 rolled back once the wallets were back |
| Blocked the wallet from the queue | Events that are not sent | about 4½ minutes | All 25 completed, and reporting caught up |
| Switched off both wallets | Events that are not sent, because of *no reports* | about 8 minutes after the last report. **Since fixed**, see below | |

Both alarms also reached us by mail.

### What only the real AWS showed

1. **The game server could not find the wallet** in the first deployment. ECS Service Connect gives a service
   only the internal names that exist when it is deployed, and we created all services at once. All bets stayed
   open, no money moved, and after the fix recovery closed all 60 open rounds by itself. The Terraform code now
   creates the wallet first, and the second deployment needed no manual fix. *No alarm fired* the first time:
   the wallet had no errors, it just got no calls. That is why the alarm for open bets exists.
2. **"No reports" was noticed late.** The alarm should need two minutes without reports, but took about eight,
   because CloudWatch first looks for older reports. Now a minute without reports counts as a very old one
   (`FILL` in `alarms.tf`). We compared both on AWS with simulated reports, stopped four times: the old alarm took
   7½ to 8 minutes, the new one 2½ to 3. It gave no false alarm in about 1½ hours of normal reports. The new alarm
   has not run with the real services yet.
3. **A new deployment sends two false alarms**, because nothing reports before the services run. Both cleared
   within about two minutes.
4. **Stopping takes time.** The wallets ran on for over a minute after they had left the load balancer, and bets
   sent in that time still went through. A test must wait until the containers have really stopped.

**Not tested:** SIGKILL (ECS asks first), injected faults and a frozen queue, which only the local chaos run has.

## What the Terraform code leaves out

It is a first version for a test account, so it has less than the diagram above: no WAF, HTTPS, EventBridge
or scheduled reconciliation, and one NAT gateway instead of one per zone. Its alarms cover bets that stay open,
events that are not sent, dead letters, old unread events, server errors and database connections. [infra/README.md](../infra/README.md) lists what is
only acceptable in a sandbox.

## Monitoring

| Alarm | Reason |
|---|---|
| Any reconciliation mismatch | Money is wrong: someone looks at it now |
| Wallet calls under 300 ms fall below 99.9% | Our service target |
| Open rounds older than 2 minutes, or no reports of them (in the Terraform code) | A credit or rollback is stuck, or no game server works |
| Oldest unsent event older than 2 minutes, or no reports (in the Terraform code) | The publisher has stopped, or no wallet works |
| Any message in a DLQ | A consumer cannot handle an event |
| Database connections, and time waiting for locks | Early signs of overload |

The services already use OpenTelemetry, so traces can go to X-Ray or another backend through a
collector, without changing the services' own code.

## Suggested order

1. ~~Fix items 1 and 2.~~ Done.
2. ~~Add the outbox, publisher and one example consumer locally.~~ Done.
3. ~~Write the infrastructure as code.~~ Done with Terraform.
4. ~~Deploy to a test account and repeat the chaos run with a real RDS failover.~~ Done, see [the results](#results-on-aws).

## Open questions

- Which regions do the licences allow player data and ledgers to be stored in?
- How long must the ledger be kept, and who may read it?
- How much data loss and downtime is acceptable if a whole region fails? Multi-AZ does not cover that.
