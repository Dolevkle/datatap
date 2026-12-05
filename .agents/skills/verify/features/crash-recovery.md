# Crash recovery

When the process running datatap dies mid-resource, datatap keeps every earlier resource committed and rolls back the resource in progress: its rows, its table creation and its cursor. The next run starts that resource from the old cursor and loads every record exactly once.

## Sub-features

- `crash-rollback` a SIGKILL during `orders`, after a batch was written, leaves no `orders` table, rows or cursor.
- `crash-keep-earlier` `customers`, which finished before the kill, stays committed.
- `crash-rerun` the rerun loads all 250 orders with no duplicates and stores the final cursor.

## How to get to it (user POV)

- The app's process crashes, is OOM-killed, or is redeployed while `datatap({ destination }).run(resources)` is in flight, and the app runs again on restart.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`). `journeys.sh` gives each journey `<base>-<journey>.db` or `.duckdb`, `<dir>/<journey>`, or its own bucket.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey crash --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`. It exits 1 if any check fails and prints the evidence folder last.
- **`crash/kill` checks.** `run-exit` is 137. `killed-while-orders-page-4-hangs`: the server's last `hanging` line is `/orders page=4`. `batch-written-before-kill`: the last `progress` line is `batch-loaded:orders:50`, so one batch was written inside the uncommitted transaction. Then `customers-rows` and `customers-distinct-ids` are 5, `orders-table` is `missing`, `state-tables` is `["customers"]`, and on filesystem and S3 `no-stray-files` is `[]`.
- **`crash/rerun` checks.** `run-exit` 0, `outcomes` `customers:loaded:5` and `orders:loaded:250`, `orders-rows` and `orders-distinct-ids` 250, `orders-load-ids` only the rerun's load id, `orders-state-cursor` `value` `2026-01-01T02:04:00.000Z` with boundary `["[249]","[250]"]`, `orders-cursor-matches-max-row`, and `state-tables` `["customers","orders"]`. `customers-rows` and `customers-distinct-ids` are 5 and `customers-load-ids` is the rerun's. On SQLite, `orders-timestamps-stored-as-utc-micros` also runs; on filesystem and S3, `no-stray-files` is `[]`.
- **Other kill points.** Drive by hand with `serve --hang-on-page 1` (kill before any orders page arrives) or `--hang-on-page 10` (kill at the last page), then `dump`. The stored end state is the same: 5 `customers` rows, no `orders` table, and state only for `customers`. `check crash/kill` does not fit these runs: `killed-while-orders-page-4-hangs` fails for any page but 4, and at page 1 `batch-written-before-kill` fails too, because no batch is written before the kill.

## Gotchas

- Killing the `vpx` wrapper instead of `node` leaves the child process running, so the "crash" never happens. The script uses `node` for this reason.
- With the default 250 orders and page size 25 there are 10 pages. A `--hang-on-page` above 10 never hangs, and the first run finishes normally. The journey then fails `run-exit` (0, not 137) instead of hanging: `journeys.sh` stops waiting when the run exits.
- The harness sets `batchSize` 50. With the library default of 1000, all 250 orders form one batch, and a kill at page 4 lands before anything is written, so it tests only the extract phase. `batch-written-before-kill` guards this precondition.
- On DuckDB the killed process's file lock goes away with the process, so the rerun opens the file at once. DuckDB stores native `TIMESTAMPTZ`, so `orders-timestamps-stored-as-utc-micros` runs on SQLite only.
- A SIGKILL never calls `rollback`: on SQL destinations the database discards the open transaction when the connection dies. On a local filesystem directory (`localDirectory()`), in-flight uploads are staged under `_datatap/tmp/` and only renamed into `<table>/` on commit, so a `SIGKILL` leaves no file under `orders/` (`no-stray-files` ignores `_datatap/`). On S3 (`s3()`), uploads buffer in memory up to 8 MiB (`PART_SIZE`) before starting a multipart upload, so the killed 50-row batch never reaches S3 and leaves no object behind. Because `SIGKILL` skips `rollback`, this journey does not catch a broken rollback call; [failure outcomes](./failure-outcomes.md) does.
