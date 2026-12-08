#!/bin/sh
set -eu

usage() {
  echo "usage: mutate.sh --out DIR [--postgres URL] [--clickhouse URL] [--destination sqlite|postgres|duckdb|clickhouse|filesystem]... [--mutation NAME]..." >&2
  exit 2
}

root="$(cd "$(dirname "$0")/../.." && pwd)"
mutations_dir="$root/verify/mutations"
out=""
postgres_url=""
clickhouse_url=""
selected=""
destinations=""

while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --out) out="$2" ;;
    --postgres) postgres_url="$2" ;;
    --clickhouse) clickhouse_url="$2" ;;
    --mutation) selected="$selected $2" ;;
    --destination) destinations="$destinations $2" ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$out" ] || usage
if [ -z "$selected" ]; then
  for patch in "$mutations_dir"/*.patch; do
    selected="$selected $(basename "$patch" .patch)"
  done
fi

mkdir -p "$out/runs"
out="$(cd "$out" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/datatap-mutate.XXXXXX")"
trap 'rm -rf "$work"' EXIT INT TERM

rsync -a --exclude /.git --exclude /node_modules --exclude /.verify-evidence "$root/" "$work/"
ln -s "$root/node_modules" "$work/node_modules"
journeys="$work/verify/scripts/journeys.sh"
if [ -z "$destinations" ]; then
  destinations="sqlite"
  [ -z "$postgres_url" ] || destinations="sqlite postgres"
fi
for destination in $destinations; do
  case "$destination" in
    sqlite | duckdb | filesystem) ;;
    postgres) [ -n "$postgres_url" ] || usage ;;
    clickhouse) [ -n "$clickhouse_url" ] || usage ;;
    *) usage ;;
  esac
done
rows="$out/matrix.tsv"
: >"$rows"

pristine() {
  diff -r -x node_modules "$root/packages" "$work/packages" >/dev/null
}

run_journeys() {
  label="$1"
  destination="$2"
  log="$3"
  evidence="$out/runs/$label-$destination"
  rm -rf "$evidence"
  echo "### $label on $destination" >>"$log"
  if [ "$destination" = sqlite ]; then
    set -- --sqlite "$work/.dbs/$label/verify.db"
  elif [ "$destination" = duckdb ]; then
    set -- --duckdb "$work/.dbs/$label/verify.duckdb"
  elif [ "$destination" = clickhouse ]; then
    set -- --clickhouse "$clickhouse_url"
  elif [ "$destination" = filesystem ]; then
    rm -rf "$work/.files/$label"
    set -- --filesystem "$work/.files/$label"
  else
    set -- --postgres "$postgres_url"
  fi
  sh "$journeys" "$@" --evidence "$evidence" >>"$log" 2>&1 && status=0 || status=$?
  first_fail="$(grep -m 1 '^FAIL ' "$evidence/checks.log" 2>/dev/null || true)"
  [ "$status" -eq 0 ] && verdict=MISSED || verdict=CAUGHT
}

baseline() {
  log="$out/$1"
  : >"$log"
  pristine || { echo "work copy differs from $root/packages" | tee -a "$log"; return 1; }
  for destination in $destinations; do
    run_journeys "$(basename "$1" .log)" "$destination" "$log"
    tail -n 2 "$log"
    [ "$verdict" = MISSED ] || { echo "baseline failed on $destination: $first_fail"; return 1; }
  done
}

location() {
  awk '
    /^\+\+\+ b\// { file = substr($2, 3) }
    /^@@/ { split($2, start, ","); line = -start[1]; inside = 1; next }
    inside && /^[-+]/ { print file ":" line; exit }
    inside && /^ / { line++ }
  ' "$1"
}

echo "== baseline before mutations"
baseline baseline-start.log

for name in $selected; do
  patch_file="$mutations_dir/$name.patch"
  log="$out/runs/$name.log"
  : >"$log"
  description="$(sed -n 's/^description: //p' "$patch_file")"
  where="$(location "$patch_file")"
  echo "== $name ($where)"
  if ! (cd "$work" && git apply -p1 "$patch_file") >>"$log" 2>&1; then
    printf '%s\t%s\t%s\tSTALE\tpatch no longer applies\t\t\t\t\t\t\t\t\t\t\n' "$name" "$description" "$where" >>"$rows"
    rsync -a --exclude node_modules "$root/packages/" "$work/packages/"
    echo "   STALE: patch no longer applies"
    continue
  fi
  result=MISSED
  first=""
  sqlite_verdict=""
  sqlite_first=""
  postgres_verdict=""
  postgres_first=""
  duckdb_verdict=""
  duckdb_first=""
  clickhouse_verdict=""
  clickhouse_first=""
  filesystem_verdict=""
  filesystem_first=""
  for destination in $destinations; do
    run_journeys "$name" "$destination" "$log"
    eval "${destination}_verdict=\$verdict"
    eval "${destination}_first=\$first_fail"
    if [ "$verdict" = CAUGHT ] && [ "$result" = MISSED ]; then
      result=CAUGHT
      first="$destination: $first_fail"
    fi
    echo "   $destination: $verdict ${first_fail:-}"
  done
  rsync -a --exclude node_modules "$root/packages/" "$work/packages/"
  pristine || { echo "could not restore the work copy after $name" >&2; exit 1; }
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$description" "$where" "$result" "$first" \
    "$sqlite_verdict" "$sqlite_first" "$postgres_verdict" "$postgres_first" \
    "$duckdb_verdict" "$duckdb_first" "$clickhouse_verdict" "$clickhouse_first" \
    "$filesystem_verdict" "$filesystem_first" >>"$rows"
done

echo "== baseline after mutations"
baseline baseline.log

node -e '
const [rows, target] = process.argv.slice(1);
const fields = ["mutation", "description", "location", "result", "firstFail", "sqlite", "sqliteFirstFail", "postgres", "postgresFirstFail", "duckdb", "duckdbFirstFail", "clickhouse", "clickhouseFirstFail", "filesystem", "filesystemFirstFail"];
const matrix = require("node:fs").readFileSync(rows, "utf8").split("\n").filter(Boolean)
  .map((line) => Object.fromEntries(line.split("\t").map((value, index) => [fields[index], value])));
require("node:fs").writeFileSync(target, JSON.stringify(matrix, null, 2) + "\n");
' "$rows" "$out/matrix.json"
rm -f "$rows"

caught="$(grep -c '"result": "CAUGHT"' "$out/matrix.json" || true)"
total="$(grep -c '"mutation":' "$out/matrix.json" || true)"
echo "mutations: $caught of $total caught"
echo "matrix: $out/matrix.json"
