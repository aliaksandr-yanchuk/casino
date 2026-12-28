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
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching" # e.g. no 5xx at all is reported as no data
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "waiting" {
  for_each            = local.waiting
  alarm_name          = "${var.name}-${each.key}"
  alarm_description   = each.value.why
  comparison_operator = "GreaterThanThreshold"
  threshold           = 120
  evaluation_periods  = 2 # one late report is no reason for a mail
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  # A minute without reports counts as a very old one: the service is not working. treat_missing_data alone
  # took 8 minutes in our test, because CloudWatch first looks for older reports.
  metric_query {
    id          = "filled"
    expression  = "FILL(oldest, 9999)"
    label       = "Age of the oldest one in seconds, or 9999 without reports"
    return_data = true
  }
  metric_query {
    id = "oldest"
    metric {
      namespace   = var.name
      metric_name = "${each.key}-oldest-seconds"
      stat        = "Maximum"
      period      = 60
    }
  }
}
