# AWS infrastructure

Terraform code for running the sandbox on AWS, following [the design](../docs/aws.md).
**It has never been deployed.** The tests show that it is consistent and follows our rules, not that AWS
accepts it.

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
| `database.tf` | Postgres with a copy in a second zone, and its password |
| `queue.tf` | the event queue and its dead-letter queue |
| `permissions.tf` | one role per service |
| `alarms.tf` | alarms, sent by mail |

```
you ──> load balancer ──> wallet (2) ──┬──> Postgres (Multi-AZ)
                     └──> game (2) ────┤
                            │          │
                            └─> wallet │      wallet ──> SQS ──> reporting (1) ──> Postgres
```

## Deploy (not tried yet)

This costs money for as long as it runs, mainly for the database, the load balancer, the NAT gateway and
the containers. Check the prices first, and destroy it afterwards.

1. Create `infra/terraform.tfvars` (git ignores it):
   ```hcl
   allowed_cidr = "<your address>/32"
   image_tag    = "<git commit>"
   alarm_email  = "<your address>"
   ```
2. `terraform init`, then create only the image repositories, because the services can't start without images:
   `terraform apply -target=aws_ecr_repository.service`
3. Build each service (`docker build --build-arg SERVICE=wallet .`), tag it with `image_tag`, and push it to
   its repository from `terraform output repositories`.
4. `terraform plan`, read it, then `terraform apply`.
5. Confirm the mail from AWS, or no alarm will reach you.
6. When finished: `terraform destroy`. **This deletes the database and all its data.**

If the services can't log in to the database after an apply that failed halfway, increase
`password_version` in `database.tf` and apply again.

## Only acceptable in a sandbox

- **No authentication and no HTTPS.** Only `allowed_cidr` can reach the services, and the money is fake.
- **One NAT gateway.** If its zone fails, the services can't reach SQS or start new tasks.
- **One database user for all services**, who also owns the tables.
- **`terraform destroy` really deletes the database**, without a final snapshot.
- **The Terraform state is a local file.** A team needs it in S3.

Not there yet: EventBridge, traces, and the scheduled reconciliation.
