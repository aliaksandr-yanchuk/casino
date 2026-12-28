locals {
  http_ports = { wallet = 3001, game = 3002 }

  # shortcut: all services share one database user, who also owns the tables. Production needs a user
  # per service, and one without the right to change the ledger's triggers.
  database_url = "postgres://${aws_db_instance.main.username}@${aws_db_instance.main.address}:5432/${aws_db_instance.main.db_name}?sslmode=verify-full&sslrootcert=/app/rds-ca.pem"

  # No FAULT_* variables, so fault injection is off.
  services = {
    wallet = {
      tasks       = 2
      environment = { QUEUE_URL = aws_sqs_queue.events.url }
      permissions = [{ Effect = "Allow", Action = ["sqs:SendMessage"], Resource = aws_sqs_queue.events.arn }]
    }
    game = {
      tasks       = 2
      environment = { WALLET_URL = "http://wallet:${local.http_ports.wallet}" }
      permissions = []
    }
    reporting = {
      tasks       = 1
      environment = { QUEUE_URL = aws_sqs_queue.events.url }
      permissions = [{ Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage"], Resource = aws_sqs_queue.events.arn }]
    }
  }
}

resource "aws_ecr_repository" "service" {
  for_each             = local.services
  name                 = "${var.name}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true # `terraform destroy` also deletes the images
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_cloudwatch_log_group" "service" {
  for_each          = local.services
  name              = "/${var.name}/${each.key}"
  retention_in_days = 14
}

resource "aws_ecs_cluster" "main" {
  name = var.name
}

# Lets the game server reach the wallets as http://wallet:3001, without the load balancer.
resource "aws_service_discovery_http_namespace" "main" {
  name = var.name
}

resource "aws_ecs_task_definition" "service" {
  for_each                 = local.services
  family                   = "${var.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.service[each.key].arn

  runtime_platform {
    cpu_architecture        = "ARM64" # as built on an Apple Silicon Mac
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name      = each.key
    image     = "${aws_ecr_repository.service[each.key].repository_url}:${var.image_tag}"
    essential = true

    # SIGTERM, then this long to finish open requests, then SIGKILL. A round that is cut off here is
    # finished by recovery in another game server.
    stopTimeout = 30

    portMappings = [
      for name, port in local.http_ports : { name = name, containerPort = port, protocol = "tcp", appProtocol = "http" } if name == each.key
    ]
    environment = [
      for name, value in merge(each.value.environment, {
        DATABASE_URL      = local.database_url
        AWS_REGION        = var.region
        OTEL_SDK_DISABLED = "true" # no trace collector on AWS yet
      }) : { name = name, value = value }
    ]
    # pg takes the password from here, because DATABASE_URL has none.
    secrets = [{ name = "PGPASSWORD", valueFrom = aws_secretsmanager_secret.database.arn }]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service[each.key].name
        awslogs-region        = var.region
        awslogs-stream-prefix = each.key
      }
    }
  }])
}

# The wallet comes first: a service only learns the internal names that exist when it is deployed. If the
# game server were created at the same time, it might never find the wallet.
resource "aws_ecs_service" "wallet" {
  name            = "wallet"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.service["wallet"].arn
  launch_type     = "FARGATE"
  desired_count   = local.services.wallet.tasks

  # New tasks start before old ones stop, so a deploy briefly doubles the database connections.
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.services.id]
  }

  health_check_grace_period_seconds = 60
  load_balancer {
    target_group_arn = aws_lb_target_group.service["wallet"].arn
    container_name   = "wallet"
    container_port   = local.http_ports.wallet
  }

  service_connect_configuration {
    enabled   = true
    namespace = aws_service_discovery_http_namespace.main.arn
    service {
      port_name      = "wallet"
      discovery_name = "wallet"
      client_alias {
        dns_name = "wallet"
        port     = local.http_ports.wallet
      }
    }
  }

  # The secret must have a value, and the load balancer must listen, before the first task starts.
  depends_on = [
    aws_secretsmanager_secret_version.database,
    aws_lb_listener.service,
    aws_iam_role_policy_attachment.execution,
    aws_iam_role_policy.execution_reads_password,
  ]
}

resource "aws_ecs_service" "other" {
  for_each        = { for name, service in local.services : name => service if name != "wallet" }
  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.service[each.key].arn
  launch_type     = "FARGATE"
  desired_count   = each.value.tasks

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.services.id]
  }

  health_check_grace_period_seconds = contains(keys(local.http_ports), each.key) ? 60 : null
  dynamic "load_balancer" {
    for_each = { for name, port in local.http_ports : name => port if name == each.key }
    content {
      target_group_arn = aws_lb_target_group.service[load_balancer.key].arn
      container_name   = load_balancer.key
      container_port   = load_balancer.value
    }
  }

  # Lets the game server call the wallet by name.
  service_connect_configuration {
    enabled   = true
    namespace = aws_service_discovery_http_namespace.main.arn
  }

  depends_on = [aws_ecs_service.wallet]
}
