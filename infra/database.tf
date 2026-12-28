locals {
  # Set here, not left to the instance size, so that tests/rules.tftest.hcl can check that all tasks fit.
  max_connections = 200
}

# The password never appears in the Terraform state: ephemeral values and write-only arguments (_wo) are
# not saved. A new value is generated in every run, but only used when password_version changes.
# To change the passwords, or if nobody can log in after a failed first apply: increase password_version
# and apply.
locals {
  password_version = 1
  # The owner creates the tables. Each service has its own login, with the rights in
  # services/migrate/permissions.sql.
  logins = { owner = "wallet", wallet = "wallet_app", game = "game_app", reporting = "reporting_app" }
}

ephemeral "random_password" "database" {
  for_each = local.logins
  length   = 40
  special  = false
}

resource "aws_secretsmanager_secret" "database" {
  for_each    = local.logins
  name_prefix = "${var.name}-database-${each.key}-"

  # shortcut: `terraform destroy` deletes it at once. With real money, keep the default of 30 days.
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "database" {
  for_each                 = local.logins
  secret_id                = aws_secretsmanager_secret.database[each.key].id
  secret_string_wo         = ephemeral.random_password.database[each.key].result
  secret_string_wo_version = local.password_version

  # Creating the database takes long and may fail. Storing the password only afterwards keeps the two
  # the same when the apply is repeated.
  depends_on = [aws_db_instance.main]
}

resource "aws_db_subnet_group" "main" {
  name       = var.name
  subnet_ids = aws_subnet.database[*].id
}

resource "aws_db_parameter_group" "main" {
  name_prefix = "${var.name}-"
  family      = "postgres18"

  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot" # what AWS reports for it, or every plan would show a change
  }
  parameter {
    name         = "max_connections"
    value        = local.max_connections
    apply_method = "pending-reboot"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "main" {
  identifier     = var.name
  engine         = "postgres"
  engine_version = "18"
  instance_class = "db.t4g.small"

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  db_name             = "wallet"
  username            = local.logins.owner
  password_wo         = ephemeral.random_password.database["owner"].result
  password_wo_version = local.password_version

  # A synchronous copy in the second zone: a committed debit survives the loss of the first one.
  multi_az               = true
  publicly_accessible    = false
  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.database.id]
  parameter_group_name   = aws_db_parameter_group.main.name

  backup_retention_period = 7

  # shortcut: `terraform destroy` deletes the database and its data at once, which suits a sandbox.
  # With real money: deletion_protection = true and skip_final_snapshot = false.
  deletion_protection = false
  skip_final_snapshot = true
}
