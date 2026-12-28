output "wallet_url" {
  value = "http://${aws_lb.main.dns_name}:${local.http_ports.wallet}"
}

output "game_url" {
  value = "http://${aws_lb.main.dns_name}:${local.http_ports.game}"
}

output "repositories" {
  description = "Push each service's image here before the first deployment."
  value       = { for name, repository in aws_ecr_repository.service : name => repository.repository_url }
}

output "test_run" {
  description = "What scripts/aws.ts needs to know."
  value = {
    account_id       = var.account_id
    region           = var.region
    wallet_url       = "http://${aws_lb.main.dns_name}:${local.http_ports.wallet}"
    game_url         = "http://${aws_lb.main.dns_name}:${local.http_ports.game}"
    cluster          = aws_ecs_cluster.main.name
    tunnel_task      = aws_ecs_task_definition.tunnel.arn
    subnets          = aws_subnet.private[*].id
    security_group   = aws_security_group.services.id
    database_id      = aws_db_instance.main.identifier
    database_host    = aws_db_instance.main.address
    password_secret  = aws_secretsmanager_secret.database["owner"].arn # sees all tables, to compare them
    dead_letters_url = aws_sqs_queue.dead_letters.url
    log_groups       = { for name, group in aws_cloudwatch_log_group.service : name => group.name }
  }
}
