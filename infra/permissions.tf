locals {
  ecs_may_use_role = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

# Used by ECS itself to start a task: pull the image, write logs, read the passwords that the task gets.
resource "aws_iam_role" "execution" {
  name               = "${var.name}-execution"
  assume_role_policy = local.ecs_may_use_role
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_reads_password" {
  name = "read-database-password"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = [for name in keys(local.logins) : aws_secretsmanager_secret.database[name].arn]
    }]
  })
}

# Used by our code: one role per service, with only what services.tf lists for it.
resource "aws_iam_role" "service" {
  for_each           = local.services
  name               = "${var.name}-${each.key}"
  assume_role_policy = local.ecs_may_use_role
}

resource "aws_iam_role_policy" "service" {
  for_each = { for name, service in local.services : name => service if length(service.permissions) > 0 }
  name     = "queue"
  role     = aws_iam_role.service[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = each.value.permissions })
}
