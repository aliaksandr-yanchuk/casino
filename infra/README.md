# AWS infrastructure

Terraform code for running the sandbox on AWS, following [the design](../docs/aws.md).
It was deployed twice to a test account, tested and deleted: see [the results](../docs/aws.md#results-on-aws).

## Check it

Needs Terraform 1.11 or newer. No AWS account or login needed, and nothing is created:

```sh
cd infra
terraform init -backend=false
terraform validate
terraform test          # the rules in tests/rules.tftest.hcl, against a simulated AWS
```

## What is where

| File | Content |
|---|---|
| `network.tf` | VPC, subnets in two zones, and who may talk to whom |
| `load_balancer.tf` | the only way in, for one address range |
| `services.tf` | wallet, game and reporting on ECS Fargate |
| `database.tf` | Postgres with a copy in a second zone, and a password for each login |
| `migrate.tf` | creates the tables and logins, before the services start |
| `queue.tf` | the event queue and its dead-letter queue |
| `permissions.tf` | one role per service |
| `alarms.tf` | alarms, sent by mail |
| `tunnel.tf` | the way into the private database for the test scripts; not running normally |

```
you ──> load balancer ──> wallet (2) ──┬──> Postgres (Multi-AZ)
                     └──> game (2) ────┤
                            │          │
                            └─> wallet │      wallet ──> SQS ──> reporting (1) ──> Postgres
```

## Deploy

About $0.34 per hour in Tokyo (list prices of December 2026, without tax), or $8 for a forgotten day, mostly
for the containers, the database and the NAT gateway. Destroy it when you are done.

You need Docker, the AWS CLI 2.32 or newer, its
[session manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html),
and an IAM user with `AdministratorAccess` in a test account. The free plan is not enough: it only allows a
smaller database.

1. Sign in. This opens the browser, and no permanent key is stored. Terraform and the scripts only ever use
   this profile, and stop if it belongs to another account than `account_id`:
   ```sh
   aws configure set region ap-northeast-1 --profile casino
   aws login --profile casino
   aws sts get-caller-identity --profile casino
   ```
2. Check the limits that new accounts may have: at least 6 vCPUs for Fargate (a deploy needs 5, the tunnel
   a quarter), and Postgres 18 on our instance size with a copy in a second zone:
   ```sh
   aws service-quotas get-service-quota --service-code fargate --quota-code L-3032A538 \
     --query Quota.Value --profile casino
   aws rds describe-orderable-db-instance-options --engine postgres --db-instance-class db.t4g.small \
     --query 'OrderableDBInstanceOptions[?MultiAZCapable && starts_with(EngineVersion, `"18"`)].EngineVersion' \
     --profile casino
   ```
3. Create `infra/terraform.tfvars` (git ignores it):
   ```hcl
   account_id   = "<12 digits>"
   allowed_cidr = "<your address>/32" # curl https://checkip.amazonaws.com
   image_tag    = "<git commit>"
   alarm_email  = "<your address>"
   ```
4. Create only the image repositories (and the queues, which Terraform includes), because the services
   can't start without images:
   ```sh
   terraform init
   terraform apply -target=aws_ecr_repository.service
   ```
5. Build and push the images, from the project's folder. On an Apple Silicon Mac, because the containers run
   on ARM:
   ```sh
   registry=<account_id>.dkr.ecr.ap-northeast-1.amazonaws.com
   aws ecr get-login-password --profile casino | docker login --username AWS --password-stdin $registry
   for service in wallet game reporting; do
     docker build --build-arg SERVICE=$service -t $registry/casino/$service:<image_tag> .
     docker push $registry/casino/$service:<image_tag>
   done
   ```
6. `terraform plan -out=casino.tfplan`, read it, then `terraform apply casino.tfplan`. It takes about
   15 minutes, mostly for the database. Terraform also runs the `migrate` task, and starts the services only if
   it succeeds. If not, its log is in `/casino/wallet`.
7. Confirm the mail from AWS, or no alarm will reach you. The alarms for open bets and unsent events may fire
   once at the start, because nothing reports yet. They clear within minutes.
8. Test it, from the project's folder. Both start a small container as a tunnel to the private database, to
   check the ledger afterwards, and stop it at the end:
   ```sh
   pnpm load:aws
   pnpm chaos:aws   # stops the wallets, forces a database failover, stops game and reporting
   ```
9. `terraform destroy`. **This deletes the database and all its data.** Then look for leftovers, e.g. in
   Billing the next day.

`pnpm chaos:aws` is gentler than `pnpm chaos` in three ways: ECS asks the containers to stop before it kills
them, the wallet has no artificial faults, and SQS can't be frozen.

If nobody can log in to the database after an apply that failed halfway, increase
`password_version` in `database.tf` and apply again.

## Only acceptable in a sandbox

- **No authentication and no HTTPS.** Only `allowed_cidr` can reach the services, and the money is fake.
- **One NAT gateway.** If its zone fails, the services can't reach SQS or start new tasks.
- **One database server for all services.** Each has its own login and tables, but if it fails, all stop.
- **`terraform destroy` really deletes the database**, without a final snapshot.
- **The Terraform state is a local file.** A team needs it in S3.

Not there yet: EventBridge, traces, and the scheduled reconciliation.
