# One load balancer, with the same ports as locally: wallet 3001, game 3002.
# shortcut: plain HTTP, because HTTPS needs a domain. Only acceptable with fake money and one caller.

resource "aws_lb" "main" {
  name                       = var.name
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.load_balancer.id]
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "service" {
  for_each    = local.http_ports
  name        = "${var.name}-${each.key}"
  vpc_id      = aws_vpc.main.id
  target_type = "ip"
  protocol    = "HTTP"
  port        = each.value

  # Longer than any request that is still worth waiting for; the default of 300 s slows every deploy.
  deregistration_delay = 30

  health_check {
    # /health, never /ready: ECS replaces unhealthy tasks, and during a database failover /ready
    # fails everywhere. Replacing every wallet would only make the outage longer.
    path                = "/health"
    interval            = 10
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "service" {
  for_each          = local.http_ports
  load_balancer_arn = aws_lb.main.arn
  protocol          = "HTTP"
  port              = each.value

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.service[each.key].arn
  }
}
