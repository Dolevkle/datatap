---
name: verify
description: Drive datatap the way an app developer does and prove behavior with real runs. Runs a real REST-to-SQLite or REST-to-Postgres pipeline against a local fixture API, can SIGKILL a run mid-resource or inject a 503, reruns it, and dumps stored rows, cursors and state. Use to prove a change to the engine, a destination or datatap/rest works outside unit tests, to reproduce a data-loss, duplicate or cursor bug, or before claiming a run-lifecycle fix is done.
---

# Verify datatap

datatap is a library, so its user surface is a program that calls `createPipeline(...).run(...)`. This skill drives that program for real: a real HTTP server, a real `datatap/rest` source, a real SQLite file or Postgres 17 database, real process kills. Unit tests (MSW, `memory()`) are not proof of the run lifecycle; this is.

Paths below are relative to the repo root. Run everything from the repo root.

## Pieces

| Piece                                          | What it does                                                                                                                                                                                                                                         |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `examples/verify-pipeline.ts`                  | The harness, type-checked by `vp check` so it tracks the public API. Commands: `serve`, `run`, `dump`. Run it with plain `node` (Node 26 strips types), not `vpx`, so the PID you kill is the pipeline process itself.                              |
| `.agents/skills/verify/scripts/crash-rerun.sh` | The main journey, end to end: crash, dump, rerun, dump, incremental update, dump. Writes all logs and dumps to an evidence folder.                                                                                                                   |
| `.agents/skills/verify/scripts/postgres.sh`    | Starts, checks and removes a disposable `postgres:17-alpine` container named `datatap-verify-pg` on a random localhost port.                                                                                                                         |

The pipeline is named `verify` and has two resources from source `shop`:

- `customers`: 5 records, `write: "replace"`, `primaryKey: "id"`, a nested `address` object (flattens to `address__city`, `address__zip`).
- `orders`: 250 records by default, `write: "merge"`, `primaryKey: "id"`, `incremental: { field: "updated_at", param: "since" }`, `Link`-header pagination, 25 per page. Ids come in pairs that share an `updated_at`, so the boundary logic is exercised. `items` is an array (becomes a `json` column).

The pipeline uses `batchSize: 50` (override with `run --batch-size N`), so the crash at page 4 lands after one 50-row batch was written inside the open `orders` transaction. Client retries are off (`maxRetries: 0`), so an injected failure fails the run at once.

## Launch

SQLite needs nothing: pass a file path that does not exist yet. Use the scratchpad or `.verify-evidence/`, never a file the user owns.

Postgres needs Docker running:

```sh
.agents/skills/verify/scripts/postgres.sh up      # prints the connection URL once Postgres accepts TCP connections
```

`up` waits for `pg_isready` over TCP inside the container. The image's init phase listens only on a Unix socket, so this does not report ready until init has finished. `up` refuses if the container already exists: another agent may be using it. Set `DATATAP_VERIFY_PG=<other-name>` to run a second one side by side. `crash-rerun.sh` gives each Postgres run its own schema (`verify_<epoch>`), so runs in one container do not interfere either.

## Doctor

Run this first whenever anything looks off:

```sh
node examples/verify-pipeline.ts nope; echo "exit=$?"     # prints usage and exit=2: imports resolve and Node can run the harness
.agents/skills/verify/scripts/postgres.sh doctor         # container status, image, server version, URL
docker info --format '{{.ServerVersion}}'                # Docker is up (Postgres only)
```

If `node` fails to import `datatap`, run `vp install`. If the harness fails to type-check, the public API changed: fix `examples/verify-pipeline.ts` first.

## Drive

The whole crash journey, one command:

```sh
.agents/skills/verify/scripts/crash-rerun.sh --sqlite "$SCRATCH/verify.db"
.agents/skills/verify/scripts/crash-rerun.sh --postgres "$(.agents/skills/verify/scripts/postgres.sh url)"
```

Options: `--evidence DIR` (default `.verify-evidence/<timestamp>/`), `--hang-on-page N` (default 4), `--schema NAME` (Postgres only, default `verify_<epoch>`).

What it does:

1. Starts `serve --hang-on-page 4`, starts `run`, waits until the server logs `hanging /orders page=4`, then `kill -9`s the run. The kill lands mid-transaction on `orders`, after `customers` committed and after the first 50 orders were written (`batch-loaded rows=50`) but not committed.
2. Restarts the server without the hang and reruns against the same database.
3. Restarts the server with `--touch 3` (orders 1–3 get a newer `updated_at` and `status: "refunded"`) and runs again.

It runs `dump` after each step.

To drive the pieces by hand, for a scenario the script does not cover:

```sh
node examples/verify-pipeline.ts serve [--port 0] [--orders 250] [--page-size 25] [--hang-on-page N] [--fail-on-page N] [--touch K]
# prints: listening http://127.0.0.1:<port>; then one line per request: served|hanging|failing /orders page=N since=...
node examples/verify-pipeline.ts run --api <url> (--sqlite FILE | --postgres URL [--schema NAME]) [--batch-size 50] [--full-refresh]
# prints: progress {...} per event, then result {...} or run-error {...} (exit code 1)
node examples/verify-pipeline.ts dump (--sqlite FILE | --postgres URL [--schema NAME])
# prints: tables {...}, sample [...], state.resources {...} (written <time>)
```

Start `serve` in the background, read the URL from its `listening` line, and kill the server PID you started when done. Wait for log lines (`listening`, `hanging`) rather than sleeping for a fixed time.

`--fail-on-page N` answers page N with a 503. Expect a `run-error` with `retryable: true`, `customers` `loaded` and `orders` `failed`.

The [feature map](features/README.md) lists every journey and the end state that proves it.

## Evidence

A proof is the command, the run output, and the dump of the database after it. A green test alone is not a proof.

- Capture the action (server log showing what was served or where it hung, run log with `progress`/`result`/`run-error`, the exit status) and the stored state (`dump`).
- Check the stored state itself, not just `result.rowCount`: `rows` vs `distinct_ids` (duplicates), `max_cursor` vs `state.resources.orders.incremental.lastValue` (cursor ahead of data), `loads` (which runs wrote rows), and the `sample` values.
- Leave the fixture server in place. It is a real HTTP server, and `datatap/rest` really fetches from it. Do not swap in MSW or `memory()` for a proof.
- `crash-rerun.sh` writes `server-N.log`, `run-N.log` and `dump-N-*.txt` into the evidence folder and prints its path last. `.verify-evidence/` is git-ignored. Quote from those files in your report.

Expected healthy results (SQLite and Postgres, defaults):

| After            | `customers` | `orders`                                       | `state.resources.orders`                          |
| ---------------- | ----------- | ---------------------------------------------- | ------------------------------------------------- |
| crash (step 1)   | 5 rows      | `missing` (table creation rolled back too)     | absent                                            |
| rerun (step 2)   | 5 rows      | 250 rows, 250 distinct ids, 1 load             | `lastValue` `2026-01-01T02:04:00.000Z`, boundary `[249]`,`[250]` |
| touch (step 3)   | 5 rows      | 250 rows, 250 distinct ids, 2 loads, ids 1–3 `refunded` | `lastValue` `2026-06-01T00:03:00.000Z`, boundary `[3]` |

Any deviation is a finding. Reproduce it once more, then report it with the evidence folder.

## Cleanup

```sh
.agents/skills/verify/scripts/postgres.sh down     # removes only the datatap-verify-pg container (or $DATATAP_VERIFY_PG)
rm -f "$SCRATCH"/verify.db "$SCRATCH"/verify.db-journal
```

`crash-rerun.sh` kills the server and run PIDs it started, on exit and on failure. When driving by hand, kill the PIDs you started. Never `pkill node`. Cleanup never deletes `.verify-evidence/`: the evidence outlives the instances.
