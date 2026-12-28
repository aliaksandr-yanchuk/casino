# Speaker notes: when a bet times out

A 10-minute talk for backend colleagues. The quoted text is what to say, the rest is for you.

| Time | Part | On the screen |
|---|---|---|
| 0:00 | 1. The problem | nothing |
| 1:00 | 2. Three rules | nothing, or a whiteboard |
| 3:00 | 3. Demo | terminal |
| 5:15 | 4. What AWS showed | the results in [aws.md](aws.md#results-on-aws) |
| 6:45 | 5. The AWS sample | lesson 1 in [the comparison](aws-sample-comparison.md#1-two-debits-at-once-can-lose-one) |
| 8:00 | 6. Discussion | the three questions |

**If you run late:** skip part 5. It is the easiest to leave out.

## Before the talk

- Start Docker, then `docker compose up -d --build`.
- Run `pnpm chaos` once. You see that everything works, and get a feeling for the pauses.
- Make the terminal text large, and turn off notifications.
- Open the results and the comparison in two browser tabs.
- The demo needs no internet once the images are built. If it still fails, use [the saved output](#if-the-demo-fails).

## 1. The problem (1 min)

> A player taps "bet". The game server asks the wallet to take one euro. Then nothing comes back. The
> request times out.
>
> Did the money move?
>
> Nobody knows. Maybe the request never arrived. Maybe the money was taken and only the answer got lost.
> If we try again, we may take the money twice. If we don't, the player may have paid for nothing.
>
> I wanted to understand this problem properly before starting here. So I built a small, completely fake
> casino wallet, and then I tried to break it.

## 2. Three rules (2 min)

> The wallet follows three rules.
>
> **Rule one: every retry uses the same ID.** The game server creates the transaction ID before the first
> attempt. If the wallet has seen that ID, it doesn't move money again. It returns the first answer. So
> after a timeout, asking again is always safe.
>
> **Rule two: the ledger is never edited.** Every movement of money is a new line. If we cancel a bet, we
> don't delete it, we add a line that gives the money back. The balance is only a copy, for speed. We can
> always add up the ledger and check it.
>
> **Rule three: one lock per player.** If two bets from one player arrive together, the second one waits
> and sees the new balance. Different players never wait for each other.
>
> There is one strange case. A cancellation can arrive *before* the bet it cancels, because messages can
> overtake each other. The wallet remembers the cancellation, and refuses the bet when it finally arrives.

**Pause here.** That last case usually gets the first question.

## 3. Demo (2 min 15 s)

Run `pnpm chaos` and start talking at once. When things appear on the screen, on my laptop:

| After | You see | You say |
|---|---|---|
| 0:02 | "2000 rounds or more" | what is running |
| 0:29 to 0:47 | "Killed", "Frozen", "Back" | what is being killed |
| 0:47 to 1:26 | **nothing** | how it repairs itself |
| 1:30 | the results | what to look at |

> This plays two thousand bets, sixty at a time. The wallet is broken on purpose: it returns errors, it is
> slow, and sometimes it takes the money and then drops the connection. That is the timeout from the
> beginning.

**When the first "Killed" line appears:**

> Now it kills the wallet. Then the database. Then the database freezes, which is worse: the connections
> stay open, but nobody answers. At the end it kills the game server in the middle of its rounds.

**When nothing more appears:**

> Everything is running again, and now it repairs itself. The player's app keeps asking, always with the same
> ID. If a game server died in the middle of a round, another one finds that round after ten seconds, and
> finishes it. Nobody has to do anything by hand.

**When the results appear, point at these lines:**

> About a third of all calls to the wallet got no usable answer. It was slow, and our speed target is
> missed, which is no surprise.
>
> But look here. *One round per tap: yes.* And here: *zero mismatches*. Every cent adds up.
>
> **Being correct and being fast are two different things.** I wanted to see that correct survives when
> fast is gone.

## 4. What AWS showed (1 min 30 s)

> Then I put it on real AWS. All tests had passed on my laptop. And the first test on AWS failed.
>
> The game server could not find the wallet. I had created both at the same moment, and on AWS a service only
> learns the names that exist when it is deployed. No local test could have shown me that.
>
> Two things I found interesting. First, sixty bets were stuck, and no money was lost. After the fix, the
> system finished all sixty by itself. Second, **no alarm went off**. The wallet had no errors, because it
> got no calls. So I added an alarm for bets that stay open too long. Then I deployed again, switched off the
> wallets, and four minutes later I had the mail.
>
> After that I forced a real database failover, while bets were running. The wallet had no database for
> fifteen seconds. Six and a half thousand bets, zero mismatches.
>
> We missed the speed target there too. I doubled the CPU, and it got clearly better. But only one of three
> runs met the target. So small containers were only part of the problem, and I don't know the rest yet.

## 5. The AWS sample (1 min 15 s)

> AWS publishes a sample for a sports betting platform. I read its wallet code, to compare.
>
> Here is one example. The balance is 100. Two bets of 80 arrive together. Both read 100. Both are allowed.
> Both write 20. The player has placed 160 of bets with 100.
>
> To be fair: AWS says it is a sample and not ready for production. And it does things better than mine. It
> has a real login, and it scales by itself. Mine has no login at all.
>
> For me the lesson is not "don't use this database". You can do it safely there too. The lesson is that
> **money needs its own rules, whatever the technology.**

## 6. Discussion (2 min)

> I don't know our wallet yet, so I would like to learn from you. Three questions:
>
> 1. What happens here if a provider sends the same debit twice?
> 2. What if a cancellation arrives before its bet?
> 3. How would we find out that a balance is wrong, and how quickly?

Listen first. If it stays quiet, ask one of these:

- "What was the last strange case you saw?"
- "Which services share a database here, and is that on purpose?"

Write down the answers: they are a good list for your first weeks.

## Questions you may get

**Can this go to production?**
No. It has no login for players or providers and no HTTPS, and the balance check does not run on a schedule. It is a practice project.
The list of what is missing is in [aws.md](aws.md#what-must-change-before-the-code-could-run-there).

**Is this really microservices?**
Yes, three small ones. Each has its own tables, and they talk over HTTP and events. They share one database
server, to keep it simple. But each has its own database login, so it can't touch the tables of the others. In
production I would move the wallet to its own server first, because it holds the money.

**Why Postgres and not DynamoDB?**
The ledger line, the balance and the round rules change together in one transaction, and that is simple in
Postgres. DynamoDB can do it safely too, and would win with very high or very uneven traffic.

**Why not send bets through a queue?**
The game needs a yes or no before the round can continue. Queues are for work that can wait. The wallet uses one
for reporting.

**Doesn't the lock make it slow?**
Only for one player with several bets at the same moment. On a laptop, 2,000 rounds take about 3 seconds.

**What if the same ID arrives with a different amount?**
The wallet refuses it with a conflict error. It never guesses which one is right.

**What if the game server dies after the player has won?**
The win is saved before it is paid. Another game server finds the round and sends the same credit again.

**How do you find a wrong balance?**
A check adds up the ledger for each player and compares it with the balance. Today I start it by hand. In
production it must run by itself and raise an alarm.

**Why is there no exactly-once delivery for events?**
The sender can't know whether the queue got the message, so it may send it twice. The receiver remembers the
IDs it has counted. In the demo you can see how many duplicates were ignored.

**Did you write this yourself?**
Say it as it is, for example: "I built it with an AI coding assistant. I made the decisions, and I can explain
each of them."

**You don't know the answer?**
"Good question, I don't know. I'll check and tell you tomorrow."

## If the demo fails

Don't repair it live. Say "this is the output from my last run" and show this:

```
2000 rounds or more, 20 players (chaos-c7d54865-*), 60 at a time
Killed: wallet
Back:   wallet
Killed: postgres
Back:   postgres
Frozen: postgres
Back:   postgres
Killed: game
Killed: reporting
Frozen: queue
Back:   reporting
Back:   game
Back:   queue
2000 taps answered in 85.7 s
  had to ask again:     60
  rounds played:        2000 { completed: 1952, rolled_back: 48 }

Wallet calls: 5858 (each retry counts)
  answered:              67.48%
  answered in <300 ms:    19.60%  target 99.9%: MISSED
  p95 latency:           1001 ms

Reconciliation: 20 players, 3996 ledger entries
  0 mismatches
Saved rounds vs wallet balances: 0 mismatches
Answers vs saved rounds: 0 mismatches
One round per tap: yes

Reporting: caught up after another 0.1 s
  events not counted:   0
  duplicates ignored:   18
  dead-letter queue:    0
Reporting vs ledger: 0 mismatches
```
