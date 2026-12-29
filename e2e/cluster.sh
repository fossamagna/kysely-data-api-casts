#!/usr/bin/env bash
# Create and delete a temporary Aurora PostgreSQL Serverless v2 cluster (with Data API) for verification.
#   bash e2e/cluster.sh up     create the cluster and instance and wait until they are available
#   bash e2e/cluster.sh env    print E2E_CLUSTER_ARN / E2E_SECRET_ARN / E2E_DATABASE as export statements
#   bash e2e/cluster.sh down   delete the instance and cluster without a final snapshot
# Credentials come from the environment (AWS_PROFILE, AWS_ACCESS_KEY_ID, etc.). No default profile is set.
set -euo pipefail

export AWS_REGION="${AWS_REGION:-ap-northeast-1}"
export AWS_PAGER=""

CLUSTER_ID="kysely-data-api-casts-e2e"
INSTANCE_ID="${CLUSTER_ID}-1"
DATABASE="e2e"
PROJECT_TAG="kysely-data-api-casts-e2e"
TAGS="Key=Project,Value=${PROJECT_TAG}"
# JMESPath that extracts the Project tag value (the backquotes are a JMESPath literal, not shell expansion)
# shellcheck disable=SC2016
PROJECT_TAG_QUERY='TagList[?Key==`Project`].Value | [0]'
# Maximum time to wait for the cluster to be deleted (seconds)
DELETE_TIMEOUT_SECONDS="${DELETE_TIMEOUT_SECONDS:-1800}"

die() {
  echo "$0: $*" >&2
  exit 1
}

require_credentials() {
  if ! aws sts get-caller-identity >/dev/null 2>&1; then
    die "no usable AWS credentials. Set AWS_PROFILE (or AWS_ACCESS_KEY_ID and friends) and try again."
  fi
}

cluster_exists() {
  aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER_ID" >/dev/null 2>&1
}

instance_exists() {
  aws rds describe-db-instances --db-instance-identifier "$INSTANCE_ID" >/dev/null 2>&1
}

up() {
  if ! cluster_exists; then
    aws rds create-db-cluster \
      --db-cluster-identifier "$CLUSTER_ID" \
      --engine aurora-postgresql \
      --master-username postgres \
      --manage-master-user-password \
      --database-name "$DATABASE" \
      --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=1 \
      --enable-http-endpoint \
      --tags "$TAGS" >/dev/null
  fi
  if ! instance_exists; then
    aws rds create-db-instance \
      --db-instance-identifier "$INSTANCE_ID" \
      --db-cluster-identifier "$CLUSTER_ID" \
      --db-instance-class db.serverless \
      --engine aurora-postgresql \
      --tags "$TAGS" >/dev/null
  fi
  aws rds wait db-instance-available --db-instance-identifier "$INSTANCE_ID"
  echo "up: $CLUSTER_ID is available" >&2
}

# aws --output text prints "None" when there is no value.
require_value() {
  local name="$1" value="$2"
  if [ -z "$value" ] || [ "$value" = "None" ]; then
    die "$CLUSTER_ID has no $name. Is it up? (bash $0 up)"
  fi
}

env_() {
  local cluster_arn secret_arn
  cluster_arn=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER_ID" \
    --query 'DBClusters[0].DBClusterArn' --output text)
  secret_arn=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER_ID" \
    --query 'DBClusters[0].MasterUserSecret.SecretArn' --output text)
  require_value "cluster ARN" "$cluster_arn"
  require_value "master user secret" "$secret_arn"
  if [ -n "${AWS_PROFILE:-}" ]; then
    echo "export AWS_PROFILE=$AWS_PROFILE"
  fi
  echo "export AWS_REGION=$AWS_REGION"
  echo "export E2E_CLUSTER_ARN=$cluster_arn"
  echo "export E2E_SECRET_ARN=$secret_arn"
  echo "export E2E_DATABASE=$DATABASE"
}

# Stop unless the resource was created by this script (has the Project tag).
require_project_tag() {
  local kind="$1" tag="$2"
  if [ "$tag" != "$PROJECT_TAG" ]; then
    die "$kind is not tagged Project=$PROJECT_TAG (found: $tag); refusing to delete it."
  fi
}

down() {
  if instance_exists; then
    require_project_tag "instance $INSTANCE_ID" "$(aws rds describe-db-instances \
      --db-instance-identifier "$INSTANCE_ID" \
      --query "DBInstances[0].$PROJECT_TAG_QUERY" --output text)"
  fi
  if cluster_exists; then
    require_project_tag "cluster $CLUSTER_ID" "$(aws rds describe-db-clusters \
      --db-cluster-identifier "$CLUSTER_ID" \
      --query "DBClusters[0].$PROJECT_TAG_QUERY" --output text)"
  fi

  if instance_exists; then
    # If deletion is already in progress, delete-db-instance is rejected. Just wait with the waiter.
    aws rds delete-db-instance --db-instance-identifier "$INSTANCE_ID" --skip-final-snapshot >/dev/null || true
    aws rds wait db-instance-deleted --db-instance-identifier "$INSTANCE_ID"
  fi
  if cluster_exists; then
    local status
    status=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER_ID" \
      --query 'DBClusters[0].Status' --output text)
    if [ "$status" != "deleting" ]; then
      aws rds delete-db-cluster --db-cluster-identifier "$CLUSTER_ID" --skip-final-snapshot >/dev/null
    fi
    # There is no waiter for cluster deletion, so poll until it is gone
    local deadline=$((SECONDS + DELETE_TIMEOUT_SECONDS))
    while cluster_exists; do
      if [ "$SECONDS" -ge "$deadline" ]; then
        die "$CLUSTER_ID still exists after ${DELETE_TIMEOUT_SECONDS}s; check it in the console."
      fi
      sleep 15
    done
  fi
  echo "down: $CLUSTER_ID is gone" >&2
}

case "${1:-}" in
  up) require_credentials && up ;;
  env) require_credentials && env_ ;;
  down) require_credentials && down ;;
  *)
    echo "usage: $0 up|env|down" >&2
    exit 2
    ;;
esac
