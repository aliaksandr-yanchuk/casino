# The same settings as queue/elasticmq.conf, which the local queue uses.

resource "aws_sqs_queue" "events" {
  name                       = "${var.name}-wallet-events"
  visibility_timeout_seconds = 10
  message_retention_seconds  = 4 * 24 * 3600
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letters.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue" "dead_letters" {
  name = "${var.name}-wallet-events-dead"
  # Longer than the main queue: SQS counts a message's age from when it was first sent.
  message_retention_seconds = 14 * 24 * 3600
}
