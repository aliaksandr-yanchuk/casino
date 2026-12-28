# Comparison: our wallet and the AWS sportsbook sample

We compared this sandbox with AWS's
[event-driven sportsbook guidance](https://github.com/aws-solutions-library-samples/guidance-for-building-an-event-driven-sportsbook-on-aws)
(commit `4f95087`, November 2025).

**Conclusion:** the two projects teach different things. The sample shows how to connect services with
events on AWS. The sandbox shows how to move money correctly when things fail. A real platform needs both.

**How we compared:** by reading the sample's wallet, betting and settlement code. We did not deploy or
run it. AWS states that the sample is an architectural pattern and not production ready, so the gaps
below are lessons, not criticism.

## At a glance

| | AWS sample | Our sandbox |
|---|---|---|
| Purpose | Sports betting, whole platform | Casino wallet and a fake game server |
| Runs on | AppSync, Lambda, DynamoDB | Containers, Postgres |
| Between services | GraphQL, EventBridge, SQS, Step Functions | HTTP with retries for money, SQS events for reporting |
| Scaling with spiky traffic | **Strong:** serverless, scales on demand | Not addressed |
| Login and permissions | **Strong:** Cognito for players, IAM for services | No login. One minimal IAM role per service in the Terraform code |
| Encryption and backups | **Strong:** encrypted tables, point-in-time recovery | None locally. Encryption, TLS and backups are in the Terraform code |
| Infrastructure as code | **Yes, with deployment steps** | Terraform, deployed once to a test account |
| Correct balance under concurrency | No protection | **Row lock, tested with parallel debits** |
| Safe retries | No transaction ID | **Same ID, booked once** |
| Player's app sends a bet twice | Two bets: the server creates a new bet ID each time | **One round: the app sends the same request ID** |
| Money history | Current balance only | **Append-only ledger** |
| Crash in the middle of a bet | The bet or the payout can be lost | **Steps are saved first, and recovery finishes the round** |
| Undoing a failed bet | None | **Rollback, even if it arrives before the debit** |
| Proof | Unit tests | **Chaos run and reconciliation, locally and on AWS: 0 mismatches** |

So "our solution is safer" is true for **money correctness**. It is not true for **access control**,
where the sample is well ahead.

## Five lessons from the sample's money path

### 1. Two debits at once can lose one
The wallet [reads the balance, subtracts in code, and writes the result back](https://github.com/aws-solutions-library-samples/guidance-for-building-an-event-driven-sportsbook-on-aws/blob/4f95087/infrastructure/lambda/wallet/resolvers/app.py#L317-L333)
without checking that it is unchanged.

> Balance 100. Two bets of 80 arrive together. Both read 100, both pass the check, both write 20.
> The player has placed 160 of bets with 100.

*Ours:* `SELECT … FOR UPDATE` makes the second bet wait, see 20, and be refused.

### 2. A retry can charge twice
A deduction carries only a user and an amount. After a timeout, a retry looks like a new deduction.

*Ours:* every operation has a transactionId. A repeat returns the first result.

### 3. The money can leave without a bet
Placing a bet [deducts the stake, then saves the bet](https://github.com/aws-solutions-library-samples/guidance-for-building-an-event-driven-sportsbook-on-aws/blob/4f95087/infrastructure/lambda/betting/resolvers/app.py#L112-L132).
If saving fails, nothing returns the stake.

*Ours:* a debit that cannot be confirmed is rolled back.

### 4. A win can be marked paid when it was not
Settlement [calls the wallet, does not check for an error reply, and marks the bet settled](https://github.com/aws-solutions-library-samples/guidance-for-building-an-event-driven-sportsbook-on-aws/blob/4f95087/infrastructure/lambda/betting/settlement/stepfunctions/app.py#L173-L176).
If it stops between paying and marking, running it again pays twice.

*Ours:* a credit is retried with the same ID until the wallet confirms it.

### 5. A dead-letter queue only helps if errors reach it
The betting receiver [catches every error and returns normally](https://github.com/aws-solutions-library-samples/guidance-for-building-an-event-driven-sportsbook-on-aws/blob/4f95087/infrastructure/lambda/betting/receiver/app.py#L72-L74).
SQS then treats the message as handled: no retry, and nothing in the dead-letter queue.

*Ours:* the reporting service never deletes a message it could not handle, and a test checks that an
unreadable one reaches the dead-letter queue.

## DynamoDB is not the problem

These gaps come from how the code uses the database. One `TransactWriteItems` call could insert a
ledger entry only if its transaction ID is new, and reduce the balance only if it is high enough. That
would fix lessons 1 and 2. We stay with Postgres because our round rules are easier to express and
check there.

## What we take from the sample

| Idea | How we would use it |
|---|---|
| Event bus, with a queue and DLQ for each consumer | Done for reporting, with a queue and an outbox. EventBridge follows with the second consumer |
| Separate permissions for players and services | In the sample, only services may call the deduct operation. Ours needs the same split |
| Encryption and point-in-time recovery | In the Terraform code from day one |
| Infrastructure as code | Done with Terraform, so every environment can be built the same way |
| Suspending markets in near real time | A switch to stop new bets for a game or provider, while credits and rollbacks continue |

**What we leave out:** money as a plain balance, and GraphQL between internal services. Our wallet has
a handful of fixed operations, so plain HTTP is enough.

## What our sandbox does not prove

- It has never run under production traffic. It ran [on AWS for one test](aws.md#results-on-aws), with load from
  one laptop. No money was wrong, but it missed our speed target.
- It has no authentication, real payments, or regulatory features such as player limits.

The full list of changes needed is in [the AWS design](aws.md#what-must-change-before-the-code-could-run-there).

## Presenting this in 10 minutes

1. **The problem (1 min).** A bet times out. Did the money move? Nobody knows.
2. **The rules (2 min).** Same ID on every retry, a ledger that is never edited, one lock per player.
3. **Demo (3 min).** Run `pnpm chaos`: the wallet, Postgres and the game server are killed in
   turn, Postgres and the queue are also frozen, and reconciliation shows 0 mismatches. It takes about 90 seconds, so talk while it runs.
   Then: the same test on AWS, with a real database failover, also had 0 mismatches. It found a mistake in
   our setup that no local test could show.
4. **The comparison (2 min).** Lesson 1, with the 100 and 80 example. Then what the sample does better.
5. **Discussion (2 min).** Questions for the team:
   - What happens in our wallet if a provider sends the same debit twice?
   - What if a rollback arrives before its debit?
   - How would we find out that a balance is wrong, and how quickly?
