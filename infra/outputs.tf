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
