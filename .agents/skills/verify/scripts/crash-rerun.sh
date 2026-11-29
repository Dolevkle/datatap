#!/bin/sh
set -eu

usage() {
  echo "usage: crash-rerun.sh --sqlite FILE | --postgres URL [--schema NAME] [--evidence DIR] [--hang-on-page N]" >&2
  exit 2
}

root="$(cd "$(dirname "$0")/../../../.." && pwd)"
harness="$root/examples/verify-pipeline.ts"
target=""
schema="verify_$(date +%s)"
evidence="$root/.verify-evidence/$(date +%Y%m%d-%H%M%S)"
hang=4

while [ $# -gt 0 ]; do
  case "$1" in
    --sqlite) target="--sqlite $2"; shift 2 ;;
    --postgres) target="--postgres $2"; shift 2 ;;
    --schema) schema="$2"; shift 2 ;;
    --evidence) evidence="$2"; shift 2 ;;
    --hang-on-page) hang="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$target" ] || usage
case "$target" in --postgres*) target="$target --schema $schema" ;; esac

mkdir -p "$evidence"
server_pid=""
run_pid=""

cleanup() {
  [ -n "$run_pid" ] && kill -9 "$run_pid" 2>/dev/null || true
  [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

wait_for() {
  file="$1"
  pattern="$2"
  tries=0
  until grep -q "$pattern" "$file" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -gt 300 ]; then
      echo "timed out after 30s waiting for '$pattern' in $file" >&2
      exit 1
    fi
    sleep 0.1
  done
}

start_server() {
  log="$evidence/$1"
  shift
  node "$harness" serve "$@" >"$log" 2>&1 &
  server_pid=$!
  wait_for "$log" '^listening '
  api="$(sed -n 's/^listening //p' "$log")"
}

stop_server() {
  kill "$server_pid"
  wait "$server_pid" 2>/dev/null || true
  server_pid=""
}

step() {
  echo "== $1"
}

step "1. first run, killed with SIGKILL while orders page $hang is in flight"
start_server server-1.log --hang-on-page "$hang"
# shellcheck disable=SC2086
node "$harness" run --api "$api" $target >"$evidence/run-1.log" 2>&1 &
run_pid=$!
wait_for "$evidence/server-1.log" '^hanging '
kill -9 "$run_pid"
wait "$run_pid" 2>/dev/null && status=0 || status=$?
run_pid=""
echo "run-1 exit status: $status (137 = SIGKILL)" | tee -a "$evidence/run-1.log"
stop_server
# shellcheck disable=SC2086
node "$harness" dump $target | tee "$evidence/dump-1-after-crash.txt"

step "2. rerun against the same database, no hang"
start_server server-2.log
# shellcheck disable=SC2086
node "$harness" run --api "$api" $target >"$evidence/run-2.log" 2>&1 || true
tail -n 1 "$evidence/run-2.log"
stop_server
# shellcheck disable=SC2086
node "$harness" dump $target | tee "$evidence/dump-2-after-rerun.txt"

step "3. incremental run after the API updates orders 1-3"
start_server server-3.log --touch 3
# shellcheck disable=SC2086
node "$harness" run --api "$api" $target >"$evidence/run-3.log" 2>&1 || true
tail -n 1 "$evidence/run-3.log"
stop_server
# shellcheck disable=SC2086
node "$harness" dump $target | tee "$evidence/dump-3-after-touch.txt"

echo "evidence: $evidence"
