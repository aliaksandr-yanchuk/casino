#!/bin/sh
# Called by migrate.tf: runs the task once and waits. Fails if it fails, so that the services don't start.
set -eu
ecs() { aws ecs "$@" --profile casino --region "$REGION" --cluster "$CLUSTER" --output text; }

task=$(ecs run-task --task-definition "$TASK" --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SECURITY_GROUP]}" \
  --query 'tasks[0].taskArn')
if [ "$task" = None ]; then
  echo "The migrate task did not start" >&2
  exit 1
fi
ecs wait tasks-stopped --tasks "$task"
result=$(ecs describe-tasks --tasks "$task" --query 'tasks[0].[containers[0].exitCode, stoppedReason]')
echo "migrate: exit code and reason: $result"
case "$result" in
  0[!0-9]*) ;;
  *) echo "Look at the log group $LOG_GROUP, streams that start with migrate/" >&2; exit 1 ;;
esac
