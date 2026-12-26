# The wallet on AWS: design

How the wallet sandbox could run on AWS, why each part was chosen, and what happens when parts fail.
This is a design only. Nothing here has been deployed.

**In short:** keep the money path simple and synchronous (containers and Postgres). Use events only
for work that happens after the money has moved.

## Architecture

```mermaid
flowchart LR
  provider[Game provider] -->|HTTPS, signed requests| waf[WAF + public load balancer]

  subgraph vpc[VPC, two or more availability zones]
    waf --> wallet[Wallet API<br/>ECS Fargate, 2+ tasks]
    wallet -->|one transaction:<br/>ledger + balance + outbox| db[(Postgres<br/>RDS Multi-AZ)]
    publisher[Outbox publisher<br/>ECS task] -->|reads unpublished rows| db
    reconcile[Reconciliation<br/>scheduled ECS task] -->|checks| db
  end

  publisher --> bus[EventBridge]
  bus --> q1[SQS + DLQ] --> bonus[Bonus]
  bus --> q2[SQS + DLQ] --> report[Reporting]
  bus --> q3[SQS + DLQ] --> fraud[Fraud checks]
```

In the sandbox we wrote the game server ourselves. In a real platform it usually belongs to an
external provider that calls the wallet over the internet, so the diagram shows it outside.
The outbox, publisher and consumers don't exist in the sandbox yet.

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
a separate publisher sends it and marks it as sent.

- A crash after sending but before marking sends the event **twice**. Every consumer must therefore
  ignore an event ID it has already handled: the same idempotency rule as in the wallet.
- Events can arrive **out of order**. Consumers must not assume that a debit comes before its credit.
- The publisher must select rows by "not sent yet", not by "ID above the last one". IDs are assigned
  before commit, so a slow transaction can appear later with a lower ID and be skipped.

## What happens when something fails

| Failure | Effect | Why the money stays correct |
|---|---|---|
| A wallet task dies | Its open requests fail, and the caller retries on another task | Same transactionId: booked once or replayed |
| Database failover (plan for one to two minutes) | New bets fail, and credits and rollbacks keep retrying | A Multi-AZ standby is synchronous, so committed entries survive |
| The response is lost after commit | The caller sees a timeout and retries | The wallet returns the stored result |
| EventBridge or a consumer is down | Bonuses and reports are late, bets are not affected | Unsent rows wait in the outbox, and failed messages go to a DLQ |
| The game server dies during a round | The player gets no answer. The round is finished seconds later, and asking again returns its result | Each step is saved first, and recovery repeats it with the same transactionId |

## What must change before the code could run there

Found by reading our own code with AWS in mind.

| # | Today | Needed |
|---|---|---|
| 1 | A lost database connection used to crash the wallet. **Fixed**, and `pnpm chaos` now kills Postgres too. Still open: no timeouts, so a connection that hangs instead of closing would block requests | Connection and query timeouts. After a query timeout, close that connection: its transaction may still be open |
| 2 | `/health` fails when the database is down. Used as the load balancer check, it would make ECS replace every task during a failover | Separate "process is alive" from "database is reachable" |
| 3 | No authentication: anyone who can reach the wallet can move money | Signed requests per provider, WAF, rate limits. Secrets in Secrets Manager |
| 4 | `POST /deposit` is open, for test setup | Remove it. Deposits come from a payments service |
| 5 | Fault injection is switched on by environment variables | Refuse to start if they are set in production |
| 6 | The wallet runs migrations at startup, as the owner of the tables | A separate deploy step. The wallet's own database user gets no rights to update or delete ledger rows |
| 7 | Pending credits and rollbacks used to live only in the game server's memory. **Fixed:** rounds are saved and recovered | Nothing more here. The player's app must keep its `requestId` until it has a result |
| 8 | Reconciliation reports every open round and scans the full ledger | Ignore rounds younger than a few minutes, and check in time ranges |
| 9 | The database connection is not encrypted | TLS with certificate checks |

### Two numbers to watch

- **Connections.** Each wallet task opens up to 10 (the `pg` default). Four tasks use 40, and a deploy
  that runs old and new tasks side by side uses 80. That must stay below the Postgres limit, with room
  for the publisher and for people.
- **Shutdown time.** ECS sends SIGTERM, waits 30 seconds by default, then kills the task. Our
  services finish open requests on SIGTERM. A credit still retrying after 30 seconds is cut off, and
  recovery in another game server task finishes it.

## Monitoring

| Alarm | Reason |
|---|---|
| Any reconciliation mismatch | Money is wrong: someone looks at it now |
| Wallet calls under 300 ms fall below 99.9% | Our service target |
| Open rounds older than a few minutes | A credit or rollback is stuck |
| Age of the oldest unsent outbox row | The publisher has stopped |
| Any message in a DLQ | A consumer cannot handle an event |
| Database connections, and time waiting for locks | Early signs of overload |

The services already use OpenTelemetry, so traces can go to X-Ray or another backend through a
collector, without changing the services' own code.

## Suggested order

1. Fix the rest of item 1, and item 2.
2. Add the outbox, publisher and one example consumer locally.
3. Write the infrastructure as code (Terraform or CDK, whichever the team uses).
4. Deploy to a test account and repeat the chaos run with a real RDS failover.

## Open questions

- Which regions do the licences allow player data and ledgers to be stored in?
- How long must the ledger be kept, and who may read it?
- How much data loss and downtime is acceptable if a whole region fails? Multi-AZ does not cover that.
