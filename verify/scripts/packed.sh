#!/bin/sh
set -eu

usage() {
  echo "usage: packed.sh [--runtime node|bun|deno|workers]..." >&2
  echo "default runtimes: node bun workers" >&2
  exit 2
}

runtimes=""
while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --runtime)
      [ $# -ge 2 ] || usage
      case "$2" in
        node | bun | deno | workers) runtimes="$runtimes $2" ;;
        *)
          echo "packed.sh: unknown runtime '$2'" >&2
          usage
          ;;
      esac
      shift 2
      ;;
    *) usage ;;
  esac
done
runtimes="${runtimes:-node bun workers}"

root="$(cd "$(dirname "$0")/../.." && pwd)"
app="$(mktemp -d "${TMPDIR:-/tmp}/datatap-packed.XXXXXX")"
pids=""

cleanup() {
  for pid in $pids; do
    kill "$pid" 2>/dev/null || true
  done
  rm -rf "$app"
}
trap cleanup EXIT
trap 'exit 143' INT TERM

quietly() {
  log="$app/$1.log"
  shift
  "$@" >"$log" 2>&1 || {
    cat "$log" >&2
    exit 1
  }
}

wait_for() {
  tries=0
  until grep -Eq "$2" "$1" 2>/dev/null; do
    if ! kill -0 "$3" 2>/dev/null; then
      cat "$1" >&2
      echo "process $3 exited before '$2' appeared in $1" >&2
      exit 1
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 1500 ]; then
      cat "$1" >&2
      echo "timed out after 30s waiting for '$2' in $1" >&2
      exit 1
    fi
    sleep 0.02
  done
}

cd "$root"
quietly build vp run -r build

cp verify/packed/* "$app"
cat >"$app/package.json" <<'JSON'
{
  "private": true,
  "type": "module",
  "dependencies": { "datatap": "*" },
  "devDependencies": { "wrangler": "4.171.1" }
}
JSON
cat >"$app/pnpm-workspace.yaml" <<'YAML'
minimumReleaseAge: 1440
permissions:
  esbuild:
    build: false
  workerd:
    build: false
overrides:
YAML
for package in packages/*/; do
  (cd "$package" && vp pm pack --json --pack-destination "$app/tarballs") |
    node -p 'const { name, filename } = JSON.parse(require("node:fs").readFileSync(0, "utf8")); `  "${name}": "file:${filename}"`' \
      >>"$app/pnpm-workspace.yaml"
done
quietly install vp install -- --dir "$app"

node verify/pipeline.ts serve >"$app/serve.log" 2>&1 &
pids="$pids $!"
wait_for "$app/serve.log" '^listening ' "$!"
api="$(sed -n 's/^listening //p' "$app/serve.log")"

cd "$app"
passed=""
failed=""
for runtime in $runtimes; do
  echo "=== packed: $runtime ==="
  out="$app/$runtime.out"
  case "$runtime" in
    node)
      agent="Node.js/"
      node main.ts "$api" >"$out" 2>&1 || true
      ;;
    bun)
      agent="Bun/"
      bun main.ts "$api" >"$out" 2>&1 || true
      ;;
    deno)
      agent="Deno/"
      deno run --allow-all main.ts "$api" >"$out" 2>&1 || true
      ;;
    workers)
      agent="Cloudflare-Workers"
      WRANGLER_SEND_METRICS=false node_modules/.bin/wrangler dev --ip 127.0.0.1 --port 0 >"$app/wrangler.log" 2>&1 &
      pids="$pids $!"
      wait_for "$app/wrangler.log" 'Ready on |ERROR' "$!"
      worker="$(sed -n 's/.*Ready on //p' "$app/wrangler.log")"
      if [ -n "$worker" ]; then
        curl -sS --max-time 60 "$worker/?api=$api" >"$out" 2>&1 || true
      else
        cp "$app/wrangler.log" "$out"
      fi
      ;;
  esac
  cat "$out"
  if grep -q "^PASS $agent" "$out" && ! grep -qv "^PASS $agent" "$out"; then
    passed="$passed $runtime"
  else
    failed="$failed $runtime"
  fi
done

echo "=== packed summary ==="
echo "passed:${passed:- none}"
echo "failed:${failed:- none}"

[ -z "$failed" ]
