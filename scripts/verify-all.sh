#!/bin/sh
set -eu

ALL_DESTINATIONS="sqlite duckdb filesystem filesystem-parquet postgres mysql clickhouse redis s3"
NO_DOCKER_DESTINATIONS="sqlite duckdb filesystem filesystem-parquet"

usage() {
  echo "usage: verify-all.sh [--destination sqlite|duckdb|filesystem|filesystem-parquet|postgres|mysql|clickhouse|redis|s3]... [--no-docker] [--runtime node|bun|deno]" >&2
  exit 2
}

destinations=""
no_docker=0
runtime="node"

while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --destination)
      [ $# -ge 2 ] || usage
      case "$2" in
        sqlite|duckdb|filesystem|filesystem-parquet|postgres|mysql|clickhouse|redis|s3)
          destinations="$destinations $2"
          ;;
        *)
          echo "verify-all: unknown destination '$2'" >&2
          usage
          ;;
      esac
      shift 2
      ;;
    --no-docker)
      no_docker=1
      shift
      ;;
    --runtime)
      [ $# -ge 2 ] || usage
      case "$2" in
        node|bun|deno)
          runtime="$2"
          ;;
        *)
          echo "verify-all: unknown runtime '$2'" >&2
          usage
          ;;
      esac
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "verify-all: unknown argument '$1'" >&2
      usage
      ;;
  esac
done

if [ -z "$destinations" ]; then
  if [ "$no_docker" -eq 1 ]; then
    destinations="$NO_DOCKER_DESTINATIONS"
  else
    destinations="$ALL_DESTINATIONS"
  fi
elif [ "$no_docker" -eq 1 ]; then
  for dest in $destinations; do
    case "$dest" in
      postgres|mysql|clickhouse|redis|s3)
        echo "verify-all: --no-docker cannot be combined with --destination $dest" >&2
        exit 2
        ;;
    esac
  done
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
scripts_dir="$root/verify/scripts"
tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/datatap-verify-all.XXXXXX")"
evidence_root="$root/.verify-evidence/verify-all-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$evidence_root"

export DATATAP_VERIFY_PG="datatap-verify-pg-$$"
export DATATAP_VERIFY_MYSQL="datatap-verify-mysql-$$"
export DATATAP_VERIFY_FLOCI="datatap-verify-floci-$$"
export DATATAP_VERIFY_CH="datatap-verify-ch-$$"
export DATATAP_VERIFY_REDIS="datatap-verify-redis-$$"
started_pg=0
started_mysql=0
started_ch=0
started_redis=0
started_floci=0
postgres_url="${DATATAP_VERIFY_PG_URL:-}"
mysql_url="${DATATAP_VERIFY_MYSQL_URL:-}"
clickhouse_url="${DATATAP_VERIFY_CH_URL:-}"
redis_url="${DATATAP_VERIFY_REDIS_URL:-}"
s3_endpoint="${DATATAP_VERIFY_S3_ENDPOINT:-}"

cleanup() {
  if [ "$started_pg" -eq 1 ]; then
    "$scripts_dir/postgres.sh" down >/dev/null 2>&1 || true
  fi
  if [ "$started_mysql" -eq 1 ]; then
    "$scripts_dir/mysql.sh" down >/dev/null 2>&1 || true
  fi
  if [ "$started_ch" -eq 1 ]; then
    "$scripts_dir/clickhouse.sh" down >/dev/null 2>&1 || true
  fi
  if [ "$started_redis" -eq 1 ]; then
    "$scripts_dir/redis.sh" down >/dev/null 2>&1 || true
  fi
  if [ "$started_floci" -eq 1 ]; then
    "$scripts_dir/floci.sh" down >/dev/null 2>&1 || true
  fi
  rm -rf "$tmpdir"
}
trap cleanup EXIT INT TERM

passed=""
failed=""

journeys() {
  sources=""
  [ -z "$postgres_url" ] || sources="$sources --source-postgres $postgres_url"
  [ -z "$mysql_url" ] || sources="$sources --source-mysql $mysql_url"
  # shellcheck disable=SC2086
  "$scripts_dir/journeys.sh" --runtime "$runtime" $sources "$@"
}

run_destination() {
  dest="$1"
  dest_evidence="$evidence_root/$dest"
  echo "=== verify-all: $dest ==="

  case "$dest" in
    sqlite)
      journeys --sqlite "$tmpdir/sqlite.db" --evidence "$dest_evidence"
      ;;
    duckdb)
      journeys --duckdb "$tmpdir/duckdb.duckdb" --evidence "$dest_evidence"
      ;;
    filesystem)
      journeys --filesystem "$tmpdir/filesystem" --format jsonl --evidence "$dest_evidence"
      ;;
    filesystem-parquet)
      journeys --filesystem "$tmpdir/filesystem-parquet" --format parquet --evidence "$dest_evidence"
      ;;
    postgres)
      journeys --postgres "$postgres_url" --evidence "$dest_evidence"
      ;;
    mysql)
      journeys --mysql "$mysql_url" --evidence "$dest_evidence"
      ;;
    clickhouse)
      if [ -z "$clickhouse_url" ]; then
        started_ch=1
        clickhouse_url="$("$scripts_dir/clickhouse.sh" up)"
      fi
      journeys --clickhouse "$clickhouse_url" --evidence "$dest_evidence"
      ;;
    redis)
      if [ -z "$redis_url" ]; then
        started_redis=1
        redis_url="$("$scripts_dir/redis.sh" up)"
      fi
      journeys --redis "$redis_url" --evidence "$dest_evidence"
      ;;
    s3)
      if [ -z "$s3_endpoint" ]; then
        started_floci=1
        s3_endpoint="$("$scripts_dir/floci.sh" up)"
      fi
      journeys --s3 "$s3_endpoint" --evidence "$dest_evidence"
      ;;
  esac
}

case " $destinations " in
  *" postgres "*)
    if [ -z "$postgres_url" ]; then
      started_pg=1
      postgres_url="$("$scripts_dir/postgres.sh" up)"
    fi
    ;;
esac

case " $destinations " in
  *" mysql "*)
    if [ -z "$mysql_url" ]; then
      started_mysql=1
      mysql_url="$("$scripts_dir/mysql.sh" up)"
    fi
    ;;
esac

for dest in $destinations; do
  if run_destination "$dest"; then
    passed="$passed $dest"
  else
    failed="$failed $dest"
  fi
done

echo "=== verify-all summary ==="
echo "passed:${passed:- none}"
echo "failed:${failed:- none}"
echo "evidence: $evidence_root"

[ -z "$failed" ]
