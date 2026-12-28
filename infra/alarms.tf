resource "aws_sns_topic" "alarms" {
  name = "${var.name}-alarms"
}

resource "aws_sns_topic_subscription" "alarms" {
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# Things that must not wait long. Every 30 seconds a service logs `message` with the age of the oldest one,
# in the field oldestSeconds. This makes a metric and an alarm of each.
locals {
  waiting = {
    open-rounds = {
      service = "game"
      message = "open rounds"
      why     = "A bet has been open for over 2 minutes, or no game server reports. Recovery normally needs seconds."
    }
    unsent-events = {
      service = "wallet"
      message = "unsent events"
      why     = "An event has been unsent for over 2 minutes, or no wallet reports. Bets work, but reporting is out of date."
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "waiting" {
  for_each       = local.waiting
  name           = "${var.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.service[each.value.service].name
  pattern        = "{ $.msg = \"${each.value.message}\" }"
  metric_transformation {
    namespace = var.name
    name      = "${each.key}-oldest-seconds"
    value     = "$.oldestSeconds"
  }
}

locals {
  alarms = merge(
    {
      dead-letters = {
        why        = "An event could not be handled 5 times: someone must look at it."
        namespace  = "AWS/SQS", metric = "ApproximateNumberOfMessagesVisible", statistic = "Maximum", above = 0
        dimensions = { QueueName = aws_sqs_queue.dead_letters.name }
      }
      old-events = {
        why        = "Reporting has stopped or can't keep up."
        namespace  = "AWS/SQS", metric = "ApproximateAgeOfOldestMessage", statistic = "Maximum", above = 300
        dimensions = { QueueName = aws_sqs_queue.events.name }
      }
      database-connections = {
        why        = "Above 75% of the limit. At 100%, bets fail."
        namespace  = "AWS/RDS", metric = "DatabaseConnections", statistic = "Maximum", above = local.max_connections * 0.75
        dimensions = { DBInstanceIdentifier = aws_db_instance.main.identifier }
      }
    },
    {
      for name, waiting in local.waiting : name => {
        why        = waiting.why
        namespace  = var.name, metric = "${name}-oldest-seconds", statistic = "Maximum", above = 120
        dimensions = {}
        missing    = "breaching" # no reports: the service is not working
      }
    },
    {
      # The game server calls the wallet directly, so the load balancer doesn't see those errors.
      wallet-errors-for-game = {
        why        = "The wallet answers the game server with server errors."
        namespace  = "AWS/ECS", metric = "HTTPCode_Target_5XX_Count", statistic = "Sum", above = 10
        dimensions = { TargetDiscoveryName = "wallet" }
      }
    },
    {
      for name, port in local.http_ports : "${name}-errors" => {
        why        = "The ${name} service answers with server errors."
        namespace  = "AWS/ApplicationELB", metric = "HTTPCode_Target_5XX_Count", statistic = "Sum", above = 10
        dimensions = { LoadBalancer = aws_lb.main.arn_suffix, TargetGroup = aws_lb_target_group.service[name].arn_suffix }
      }
    },
  )
}

resource "aws_cloudwatch_metric_alarm" "main" {
  for_each            = local.alarms
  alarm_name          = "${var.name}-${each.key}"
  alarm_description   = each.value.why
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dimensions
  statistic           = each.value.statistic
  comparison_operator = "GreaterThanThreshold"
  threshold           = each.value.above
  period              = 60
  evaluation_periods  = try(each.value.missing, "") == "breaching" ? 2 : 1 # one late report is no reason for a mail
  treat_missing_data  = try(each.value.missing, "notBreaching")            # e.g. no 5xx at all is reported as no data
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}
