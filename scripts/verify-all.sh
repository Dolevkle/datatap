#!/bin/sh
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
runs="$(node "$root/verify/pipeline.ts" targets)"

names_of() {
  printf '%s\n' "$1" | cut -d'|' -f1 | tr '\n' ' ' | sed 's/ $//'
}

ALL_DESTINATIONS="$(names_of "$runs")"
NO_DOCKER_DESTINATIONS="$(names_of "$(printf '%s\n' "$runs" | grep '^[^|]*||')")"

usage() {
  echo "usage: verify-all.sh [--destination $(echo "$ALL_DESTINATIONS" | tr ' ' '|')]... [--no-docker]" >&2
  exit 2
}

destinations=""
no_docker=0

while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --destination)
      [ $# -ge 2 ] || usage
      case " $ALL_DESTINATIONS " in
        *" $2 "*)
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
    case " $NO_DOCKER_DESTINATIONS " in
      *" $dest "*) ;;
      *)
        echo "verify-all: --no-docker cannot be combined with --destination $dest" >&2
        exit 2
        ;;
    esac
  done
fi

scripts_dir="$root/verify/scripts"
tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/datatap-verify-all.XXXXXX")"
evidence_root="$root/.verify-evidence/verify-all-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$evidence_root"

export DATATAP_VERIFY_PG="datatap-verify-pg-$$"
export DATATAP_VERIFY_FLOCI="datatap-verify-floci-$$"
export DATATAP_VERIFY_CH="datatap-verify-ch-$$"

cleanup() {
  for started in "$tmpdir"/started.*; do
    [ -e "$started" ] || continue
    "$scripts_dir/${started##*/started.}" down >/dev/null 2>&1 || true
  done
  rm -rf "$tmpdir"
}
trap cleanup EXIT INT TERM

service_url() {
  if [ ! -e "$tmpdir/url.$1" ]; then
    eval "url=\${$2:-}"
    if [ -z "$url" ]; then
      : >"$tmpdir/started.$1"
      url="$("$scripts_dir/$1" up)"
    fi
    printf '%s' "$url" >"$tmpdir/url.$1"
  fi
  cat "$tmpdir/url.$1"
}

passed=""
failed=""

source_postgres_url="${DATATAP_VERIFY_PG_URL:-}"
case " $destinations " in
  *" postgres "*) source_postgres_url="$(service_url postgres.sh DATATAP_VERIFY_PG_URL)" ;;
esac

run_destination() {
  IFS='|' read -r dest service url_env flag file extra <<EOF
$(printf '%s\n' "$runs" | grep "^$1|")
EOF
  echo "=== verify-all: $dest ==="

  if [ -n "$service" ]; then
    location="$(service_url "$service" "$url_env")"
  else
    location="$tmpdir/$file"
  fi

  set -- "$flag" "$location" --evidence "$evidence_root/$dest"
  [ -z "$source_postgres_url" ] || set -- "$@" --source-postgres "$source_postgres_url"
  # shellcheck disable=SC2086
  "$scripts_dir/journeys.sh" "$@" $extra
}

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
