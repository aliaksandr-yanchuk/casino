# The rules that matter, checked against a simulated AWS: `terraform test` needs no account and creates
# nothing. It shows that the code follows our rules, not that AWS would accept it.

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["zone-a", "zone-b", "zone-c"] }
  }
  # The provider checks the format of ARNs, so the simulated ones must look real.
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:loadbalancer/app/casino/1" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:targetgroup/casino/1" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/casino" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-1:123456789012:task-definition/casino:1" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:123456789012:casino" }
  }
  mock_resource "aws_service_discovery_http_namespace" {
    defaults = { arn = "arn:aws:servicediscovery:ap-northeast-1:123456789012:namespace/ns-1" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:casino" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:ap-northeast-1:123456789012:casino" }
  }
}

# The simulated secrets all get the same ARN, so give each its own.
override_resource {
  target = aws_secretsmanager_secret.database["owner"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:owner" }
}
override_resource {
  target = aws_secretsmanager_secret.database["wallet"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:wallet" }
}
override_resource {
  target = aws_secretsmanager_secret.database["game"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:game" }
}
override_resource {
  target = aws_secretsmanager_secret.database["reporting"]
  values = { arn = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:reporting" }
}

variables {
  account_id      = "123456789012"
  migrate_command = "true" # does nothing. The real one would call AWS, even from a test
  allowed_cidr    = "203.0.113.7/32"
  image_tag       = "test"
  alarm_email     = "alarms@example.com"
}

run "nothing_is_open_to_the_world" {
  assert {
    condition     = !aws_db_instance.main.publicly_accessible
    error_message = "The database must not have a public address."
  }
  assert {
    condition     = alltrue([for rule in aws_vpc_security_group_ingress_rule.you_to_load_balancer : rule.cidr_ipv4 == var.allowed_cidr])
    error_message = "Only allowed_cidr may reach the load balancer."
  }
  assert {
    condition = alltrue([
      for rule in concat(
        values(aws_vpc_security_group_ingress_rule.load_balancer_to_services),
        [aws_vpc_security_group_ingress_rule.game_to_wallet, aws_vpc_security_group_ingress_rule.services_to_database],
      ) : rule.cidr_ipv4 == null
    ])
    error_message = "Services and database accept traffic only from other security groups, never from addresses."
  }
  assert {
    condition     = alltrue([for service in concat([aws_ecs_service.wallet], values(aws_ecs_service.other)) : service.network_configuration[0].assign_public_ip != true])
    error_message = "Services must not have public addresses."
  }
}

run "refuses_the_whole_internet" {
  command = plan
  variables {
    allowed_cidr = "0.0.0.0/0"
  }
  expect_failures = [var.allowed_cidr]
}

run "committed_money_survives" {
  assert {
    condition     = aws_db_instance.main.multi_az && aws_db_instance.main.storage_encrypted && aws_db_instance.main.backup_retention_period >= 7
    error_message = "The database needs a copy in a second zone, encryption and a week of backups."
  }
  assert {
    condition     = contains([for p in aws_db_parameter_group.main.parameter : "${p.name}=${p.value}"], "rds.force_ssl=1")
    error_message = "The database must refuse connections without TLS."
  }
  assert {
    condition     = alltrue([for t in concat(values(aws_ecs_task_definition.service), [aws_ecs_task_definition.migrate]) : strcontains(t.container_definitions, "sslmode=verify-full")])
    error_message = "Every service must check the database's certificate."
  }
}

run "all_connections_fit" {
  assert {
    # During a deploy old and new tasks run side by side. 20 are kept for people and for RDS itself.
    condition     = sum([for s in local.services : s.tasks]) * tonumber(regex("max: (\\d+),", file("../packages/shared/src/db.ts"))[0]) * 2 + 20 <= local.max_connections
    error_message = "During a deploy the services could use up all database connections."
  }
}

run "each_service_has_only_its_own_permissions" {
  assert {
    condition = {
      for name, policy in aws_iam_role_policy.service : name => jsondecode(policy.policy).Statement[*].Action
      } == {
      wallet    = [["sqs:SendMessage"]]
      reporting = [["sqs:ReceiveMessage", "sqs:DeleteMessage"]]
    }
    error_message = "The wallet may only send, reporting may only receive and delete, the game server may do nothing."
  }
  assert {
    condition     = alltrue([for policy in aws_iam_role_policy.service : !strcontains(policy.policy, "*")])
    error_message = "No wildcards in the services' permissions."
  }
}

run "only_the_tunnel_can_be_entered" {
  assert {
    condition     = alltrue([for service in concat([aws_ecs_service.wallet], values(aws_ecs_service.other)) : service.enable_execute_command != true])
    error_message = "Nobody may open a session in a running service."
  }
  assert {
    condition     = alltrue([for action in jsondecode(aws_iam_role_policy.tunnel.policy).Statement[0].Action : startswith(action, "ssmmessages:")])
    error_message = "The tunnel may only open sessions."
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.tunnel.container_definitions, "secrets")
    error_message = "The tunnel must not know the database password."
  }
}

run "each_login_gets_only_its_own_password" {
  assert {
    condition = alltrue([
      for name, t in aws_ecs_task_definition.service :
      jsondecode(t.container_definitions)[0].secrets[*].valueFrom == ["arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:${name}"] &&
      strcontains(t.container_definitions, "postgres://${name}_app@")
    ])
    error_message = "A service must use its own login, and get no other password. Only migrate gets the owner's."
  }
  assert {
    condition = {
      for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s.name => reverse(split(":", s.valueFrom))[0]
      } == {
      PGPASSWORD             = "owner"
      WALLET_APP_PASSWORD    = "wallet"
      GAME_APP_PASSWORD      = "game"
      REPORTING_APP_PASSWORD = "reporting"
    }
    error_message = "migrate must give each login the password that its service gets."
  }
  assert {
    condition     = alltrue([for login in setsubtract(values(local.logins), [local.logins.owner]) : strcontains(file("../services/migrate/permissions.sql"), "TO ${login};")])
    error_message = "Every service login needs rights in permissions.sql."
  }
}

run "no_password_and_no_faults_in_the_settings" {
  assert {
    condition = alltrue(flatten([
      for t in aws_ecs_task_definition.service : [
        for e in jsondecode(t.container_definitions)[0].environment : !strcontains(e.name, "PASSWORD") && !startswith(e.name, "FAULT_")
      ]
    ]))
    error_message = "Passwords come from Secrets Manager, and fault injection stays off."
  }
  assert {
    condition     = alltrue([for t in aws_ecs_task_definition.service : jsondecode(t.container_definitions)[0].secrets[*].name == ["PGPASSWORD"]])
    error_message = "Every service gets one database password, as a secret."
  }
}

run "a_database_failover_does_not_restart_the_services" {
  assert {
    condition     = alltrue([for t in aws_lb_target_group.service : t.health_check[0].path == "/health"])
    error_message = "Use /health: /ready fails during a failover, and ECS would replace every task."
  }
}

run "whatever_waits_too_long_raises_an_alarm" {
  variables {
    reported_in = {
      open-rounds   = "../services/game/src/recovery.ts"
      unsent-events = "../services/wallet/src/publisher.ts"
    }
  }
  assert {
    condition = keys(var.reported_in) == keys(aws_cloudwatch_log_metric_filter.waiting) && alltrue([
      for name, filter in aws_cloudwatch_log_metric_filter.waiting : (
        strcontains(file(var.reported_in[name]), "log.info(rows[0]!, '${regex("msg = \"([^\"]+)\"", filter.pattern)[0]}');") &&
        strcontains(file(var.reported_in[name]), "AS \"${trimprefix(filter.metric_transformation[0].value, "$.")}\"") &&
        filter.log_group_name == "/${var.name}/${split("/", var.reported_in[name])[2]}"
      )
    ])
    error_message = "The log lines in the services and the filters in alarms.tf must match, or the alarms see nothing."
  }
  assert {
    condition = alltrue([
      for name, filter in aws_cloudwatch_log_metric_filter.waiting : (
        one([for q in aws_cloudwatch_metric_alarm.waiting[name].metric_query : q.metric[0].metric_name if q.id == "oldest"]) == filter.metric_transformation[0].name &&
        one([for q in aws_cloudwatch_metric_alarm.waiting[name].metric_query : q.metric[0].namespace if q.id == "oldest"]) == filter.metric_transformation[0].namespace &&
        tonumber(regex("^FILL\\(oldest, (\\d+)\\)$", one([for q in aws_cloudwatch_metric_alarm.waiting[name].metric_query : q.expression if q.return_data == true]))[0]) > aws_cloudwatch_metric_alarm.waiting[name].threshold &&
        aws_cloudwatch_metric_alarm.waiting[name].treat_missing_data == "breaching"
      )
    ])
    error_message = "Each alarm must watch its filter's metric, and fire quickly when there are no reports."
  }
}

run "queue_behaves_like_the_local_one" {
  assert {
    condition = (
      jsondecode(aws_sqs_queue.events.redrive_policy).maxReceiveCount == tonumber(regex("maxReceiveCount = (\\d+)", file("../queue/elasticmq.conf"))[0]) &&
      aws_sqs_queue.events.visibility_timeout_seconds == tonumber(regex("defaultVisibilityTimeout = (\\d+) seconds", file("../queue/elasticmq.conf"))[0])
    )
    error_message = "infra/queue.tf and queue/elasticmq.conf must have the same settings."
  }
}
