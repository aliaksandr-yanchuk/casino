# The way into the private database for scripts/aws.ts, which checks the ledger after a load or chaos run.
# Nothing runs here normally: the script starts one task, forwards a local port through it, and stops it.
# A separate task, so that nobody needs to be able to open a session in the services themselves.

resource "aws_iam_role" "tunnel" {
  name               = "${var.name}-tunnel"
  assume_role_policy = local.ecs_may_use_role
}

resource "aws_iam_role_policy" "tunnel" {
  name = "open-sessions"
  role = aws_iam_role.tunnel.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "ssmmessages:CreateControlChannel",
        "ssmmessages:CreateDataChannel",
        "ssmmessages:OpenControlChannel",
        "ssmmessages:OpenDataChannel",
      ]
      Resource = "*" # these actions can't be limited to a resource
    }]
  })
}

resource "aws_ecs_task_definition" "tunnel" {
  family                   = "${var.name}-tunnel"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.tunnel.arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name            = "tunnel"
    image           = "${aws_ecr_repository.service["wallet"].repository_url}:${var.image_tag}" # any image with `sleep`
    command         = ["sleep", "7200"]                                                         # ends by itself if the script couldn't stop it
    essential       = true
    linuxParameters = { initProcessEnabled = true } # so that `sleep` stops at once on SIGTERM
  }])
}
