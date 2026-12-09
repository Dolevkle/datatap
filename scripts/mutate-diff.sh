#!/bin/sh
set -eu

usage() {
  echo "usage: mutate-diff.sh [BASE_REF]" >&2
  exit 2
}

if [ "${1:-}" = "--" ]; then
  shift
fi

if [ $# -gt 1 ]; then
  usage
fi

case "${1:-}" in
  -h|--help)
    usage
    ;;
esac

base="${1:-origin/main}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

if ! git rev-parse --verify "$base" >/dev/null 2>&1; then
  echo "mutate-diff: base ref '$base' not found" >&2
  exit 2
fi

raw_files="$(
  {
    git diff --name-only --diff-filter=ACMR "$base" -- 'packages/*/src/*.ts'
    git ls-files --others --exclude-standard -- 'packages/*/src/*.ts'
  } | sort -u
)"

mutate_list=""
newline="$(printf '\n_')"
newline="${newline%_}"
old_ifs="$IFS"
IFS="$newline"
for file in $raw_files; do
  [ -n "$file" ] || continue
  [ -f "$file" ] || continue
  case "$file" in
    *.test.ts|*.test-utils.ts|*.fixture.ts)
      continue
      ;;
  esac
  if [ -z "$mutate_list" ]; then
    mutate_list="$file"
  else
    mutate_list="$mutate_list,$file"
  fi
done
IFS="$old_ifs"

if [ -z "$mutate_list" ]; then
  echo "mutate-diff: no changed source files under packages/*/src against $base; skipping Stryker."
  exit 0
fi

pg_script="$root/verify/scripts/postgres.sh"
mysql_script="$root/verify/scripts/mysql.sh"
ch_script="$root/verify/scripts/clickhouse.sh"
floci_script="$root/verify/scripts/floci.sh"
redis_script="$root/verify/scripts/redis.sh"
started_pg=0
started_mysql=0
started_ch=0
started_floci=0
started_redis=0

export DATATAP_VERIFY_PG="datatap-mutate-pg-$$"
export DATATAP_VERIFY_MYSQL="datatap-mutate-mysql-$$"
export DATATAP_VERIFY_CH="datatap-mutate-ch-$$"
export DATATAP_VERIFY_FLOCI="datatap-mutate-floci-$$"
export DATATAP_VERIFY_REDIS="datatap-mutate-redis-$$"

cleanup() {
  if [ "$started_pg" -eq 1 ]; then
    "$pg_script" down >/dev/null 2>&1 || true
  fi
  if [ "$started_mysql" -eq 1 ]; then
    "$mysql_script" down >/dev/null 2>&1 || true
  fi
  if [ "$started_ch" -eq 1 ]; then
    "$ch_script" down >/dev/null 2>&1 || true
  fi
  if [ "$started_floci" -eq 1 ]; then
    "$floci_script" down >/dev/null 2>&1 || true
  fi
  if [ "$started_redis" -eq 1 ]; then
    "$redis_script" down >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

if [ -z "${DATATAP_TEST_DATABASE_URL:-}" ]; then
  started_pg=1
  DATATAP_TEST_DATABASE_URL="$("$pg_script" up)"
  export DATATAP_TEST_DATABASE_URL
fi

if [ -z "${DATATAP_TEST_MYSQL_URL:-}" ]; then
  started_mysql=1
  DATATAP_TEST_MYSQL_URL="$("$mysql_script" up)"
  export DATATAP_TEST_MYSQL_URL
fi

if [ -z "${DATATAP_TEST_CLICKHOUSE_URL:-}" ]; then
  started_ch=1
  DATATAP_TEST_CLICKHOUSE_URL="$("$ch_script" up)"
  export DATATAP_TEST_CLICKHOUSE_URL
fi

if [ -z "${DATATAP_TEST_S3_ENDPOINT:-}" ]; then
  started_floci=1
  DATATAP_TEST_S3_ENDPOINT="$("$floci_script" up)"
  export DATATAP_TEST_S3_ENDPOINT
fi

if [ -z "${DATATAP_TEST_REDIS_URL:-}" ]; then
  started_redis=1
  DATATAP_TEST_REDIS_URL="$("$redis_script" up)"
  export DATATAP_TEST_REDIS_URL
fi

echo "mutate-diff: running Stryker on $mutate_list"
vp run mutate --mutate "$mutate_list"
