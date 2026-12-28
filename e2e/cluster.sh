#!/usr/bin/env bash
# 確認用の一時的な Aurora PostgreSQL Serverless v2（Data API あり）を作る・消す。
#   bash e2e/cluster.sh up     クラスタとインスタンスを作り、使えるまで待つ
#   bash e2e/cluster.sh env    E2E_CLUSTER_ARN / E2E_SECRET_ARN / E2E_DATABASE を export 文で出す
#   bash e2e/cluster.sh down   インスタンスとクラスタを最終スナップショットなしで消す
set -euo pipefail

export AWS_PROFILE="${AWS_PROFILE:-fossamagna}"
export AWS_REGION="${AWS_REGION:-ap-northeast-1}"
export AWS_PAGER=""

CLUSTER_ID="kysely-data-api-casts-e2e"
INSTANCE_ID="${CLUSTER_ID}-1"
DATABASE="e2e"
TAGS="Key=Project,Value=kysely-data-api-casts-e2e"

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

env_() {
  local cluster_arn secret_arn
  cluster_arn=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER_ID" \
    --query 'DBClusters[0].DBClusterArn' --output text)
  secret_arn=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER_ID" \
    --query 'DBClusters[0].MasterUserSecret.SecretArn' --output text)
  echo "export AWS_PROFILE=$AWS_PROFILE"
  echo "export AWS_REGION=$AWS_REGION"
  echo "export E2E_CLUSTER_ARN=$cluster_arn"
  echo "export E2E_SECRET_ARN=$secret_arn"
  echo "export E2E_DATABASE=$DATABASE"
}

down() {
  if instance_exists; then
    aws rds delete-db-instance --db-instance-identifier "$INSTANCE_ID" --skip-final-snapshot >/dev/null || true
    aws rds wait db-instance-deleted --db-instance-identifier "$INSTANCE_ID"
  fi
  if cluster_exists; then
    aws rds delete-db-cluster --db-cluster-identifier "$CLUSTER_ID" --skip-final-snapshot >/dev/null || true
    # クラスタには waiter がないので、消えるまで見に行く
    while cluster_exists; do sleep 15; done
  fi
  echo "down: $CLUSTER_ID is gone" >&2
}

case "${1:-}" in
  up) up ;;
  env) env_ ;;
  down) down ;;
  *)
    echo "usage: $0 up|env|down" >&2
    exit 2
    ;;
esac
