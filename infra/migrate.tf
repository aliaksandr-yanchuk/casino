# Creates the tables, and the login of each service, before the services start. The only task that gets the
# owner's password. Runs again for every new image and when the passwords change.
#
# While it runs, the old version of the services still works with the database. So a migration must not break
# it: add a column in one release, and remove the old one in a later one.

resource "aws_ecs_task_definition" "migrate" {
  family                   = "${var.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name             = "migrate"
    image            = "${aws_ecr_repository.service["wallet"].repository_url}:${var.image_tag}" # every image contains it
    workingDirectory = "/app/services/migrate"
    command          = ["node", "src/main.ts"]
    essential        = true
    environment      = [{ name = "DATABASE_URL", value = local.database_urls.owner }]
    secrets = [
      { name = "PGPASSWORD", valueFrom = aws_secretsmanager_secret.database["owner"].arn },
      { name = "WALLET_APP_PASSWORD", valueFrom = aws_secretsmanager_secret.database["wallet"].arn },
      { name = "GAME_APP_PASSWORD", valueFrom = aws_secretsmanager_secret.database["game"].arn },
      { name = "REPORTING_APP_PASSWORD", valueFrom = aws_secretsmanager_secret.database["reporting"].arn },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service["wallet"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "migrate"
      }
    }
  }])
}

resource "terraform_data" "migrate" {
  triggers_replace = [aws_ecs_task_definition.migrate.arn, local.password_version]

  provisioner "local-exec" {
    command     = var.migrate_command
    working_dir = path.module
    environment = {
      REGION         = var.region
      CLUSTER        = aws_ecs_cluster.main.name
      TASK           = aws_ecs_task_definition.migrate.arn
      SUBNETS        = join(",", aws_subnet.private[*].id)
      SECURITY_GROUP = aws_security_group.services.id
      LOG_GROUP      = aws_cloudwatch_log_group.service["wallet"].name
    }
  }

  # What the task needs besides the resources above: passwords, and a way to the internet and the database.
  depends_on = [
    aws_secretsmanager_secret_version.database,
    aws_iam_role_policy_attachment.execution,
    aws_iam_role_policy.execution_reads_password,
    aws_route_table_association.private,
    aws_route_table_association.public,
    aws_vpc_security_group_egress_rule.services_to_anywhere,
    aws_vpc_security_group_ingress_rule.services_to_database,
  ]
}
