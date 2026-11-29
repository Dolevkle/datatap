# Crash recovery

When the process running a pipeline dies mid-resource, datatap keeps every earlier resource committed and rolls back the resource in progress: its rows, its table creation and its cursor. The next run starts that resource from the old cursor and loads every record exactly once.

## Sub-features

- `crash-rollback` a SIGKILL during `orders`, after a batch was written, leaves no `orders` table, rows or cursor.
- `crash-keep-earlier` `customers`, which finished before the kill, stays committed.
- `crash-rerun` the rerun loads all 250 orders with no duplicates and stores the final cursor.

## How to get to it (user POV)

- The app's process crashes, is OOM-killed, or is redeployed while `pipeline.run()` is in flight, and the app runs the pipeline again on restart.

## Driving it with verify-pipeline

Preconditions:

- An empty SQLite path, or a Postgres URL from `postgres.sh up`.

- **Whole journey.** Run `.agents/skills/verify/scripts/crash-rerun.sh --sqlite <file>` or `--postgres <url>`. The last line prints the evidence folder.
- **Kill point.** `server-1.log` ends with `hanging /orders page=4`. `run-1.log` ends with `run-1 exit status: 137`. Its last `progress` line is `batch-loaded` for `orders` with `rows` 50: one batch was written inside the uncommitted transaction.
- **After the crash.** `dump-1-after-crash.txt` shows `customers` with 5 rows, `"orders": "missing"`, and `state.resources` with no `orders` key.
- **Rerun.** `run-2.log` ends with `result` where `orders` has `rowCount` 250. `dump-2-after-rerun.txt` shows `orders` with `rows` 250, `distinct_ids` 250, `loads` 1, `max_cursor` at `2026-01-01T02:04:00`, and `lastValue` `2026-01-01T02:04:00.000Z`.
- **Other kill points.** Pass `--hang-on-page 1` (kill before any orders page arrives) or `--hang-on-page 10` (kill at the last page). The expected end states are the same.

## Gotchas

- Killing the `vpx` wrapper instead of `node` leaves the child pipeline running, so the "crash" never happens. The script uses `node` for this reason.
- With the default 250 orders and page size 25 there are 10 pages. A `--hang-on-page` above 10 never hangs, and the first run finishes normally.
- The harness sets `batchSize` 50. With the library default of 1000, all 250 orders form one batch, and a kill at page 4 lands before anything is written, so it tests only the extract phase. Keep `--hang-on-page` past the first full batch (page 3 or later with the defaults) so a written-but-uncommitted batch is rolled back.
