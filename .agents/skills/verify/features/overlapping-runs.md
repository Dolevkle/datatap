# Overlapping runs

Two runs can overlap, for example a cron job that starts before the last one ends, or two jobs that each run some of the same resources. Each table has its own state row, and a resource filters records with the state it reads after it claims the table under a lock that lasts until commit. The state it reads before the claim is only a hint for the request cursor. So neither run touches the other's cursor, and rows are never written twice. On Postgres both runs succeed. On SQLite the second writer waits for the write lock (up to `busyTimeoutMs`, 5000 by default) and then succeeds, and nothing is corrupted. On DuckDB one process owns the file, so overlapping runs are runs inside that process: each table has an in-process semaphore, a second run of the same table waits on it with no timeout, and a run of another table does not wait.

## Sub-features

- `overlap-merge` a run that writes only `customers` after another run committed `orders` leaves the `orders` cursor as it was.
- `overlap-lock` a run that reaches a resource another run holds waits, then sees that run's cursor and loads nothing twice.
- `overlap-fresh` two first runs that start together on an empty database load each record once. Both connect and succeed. On SQLite `connect` runs no SQL, so the one that finds the file locked waits for the other at the `BEGIN IMMEDIATE` of its first claim. DuckDB cannot run it: the second process fails at connect.

## How to get to it (user POV)

- The app runs its resources on a schedule, and a slow run is still going when the next one starts.
- The app runs one resource on one schedule and all of them on another.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, or a Postgres URL from `postgres.sh up`. Each journey uses its own fresh database (`<base>-<journey>.db` or `.duckdb`).
- DuckDB runs only `overlap-locked` of these three journeys, and prints `skipped` with the reason for `overlap-subset` and `overlap-concurrent`.

- **Whole journeys.** Run `.agents/skills/verify/scripts/journeys.sh --journey overlap-subset --journey overlap-locked --journey overlap-concurrent --postgres <url>`, and again with `--sqlite <file>` and `--duckdb <file>`.
- **`overlap-subset/race`.** Run B (`run --only customers`) reads the state, then waits on `/customers` (`serve --hang-customers`). Run A loads both resources against a second server. Then the script calls `/release` and B commits `customers`. Checks: B exits 0 with `customers:loaded:5`; `customers-load-ids` is B's; A exits 0 with `orders:loaded:250` and `orders-state-cursor` still holds A's cursor (`2026-01-01T02:04:00.000Z`, boundary `["[249]","[250]"]`), on both destinations. On SQLite B's transaction opens when it claims `customers` at its first batch, so B holds no write lock during the hang.
- **`overlap-locked/race`.** Run B loads `customers`, writes one batch of `orders`, and hangs on page 4 with the `orders` transaction open. Run A starts. On Postgres the script waits until A waits on a lock (`wait-blocked`), then releases B. On SQLite A waits at its `customers` lock, because B holds the whole file's write lock, so the script releases B once A's server has served `/customers`. Checks: B loads 250 orders; A exits 0 with `orders:loaded:0` (`waiting-run-saw-holder-cursor`); `orders-load-ids` is only B's. On SQLite A's success proves the wait, since a run that fails at once would exit 1. On DuckDB one process runs both: `run --api <A> --hold-api <B>` starts the holder run B against the same file and server B, waits until B has written its first `orders` batch (so B holds the `orders` semaphore), then starts A. B's lines appear in A's run log with a `holder-` prefix, and `journeys.sh` copies them to `overlap-locked-race.run-b.log` without it, so the same checks read both runs. A claims `orders` when its first batch of 50 rows is full, so the script releases B once A's server has served `/orders` page 2. The script cannot see the claim itself, only that it follows at once, and the end state is the same if B finishes first.
- **`overlap-locked/other-table` (DuckDB only).** After `settle`, B (a `--full-refresh` holder, so it reloads `orders` and hangs on page 4 with the `orders` semaphore held) runs in the same process as a `--only customers --full-refresh` run. The script waits for the `customers`-only run to finish before it releases B. Checks: `other-table-run-exit` 0, `other-table-outcomes` `customers:loaded:5`, `other-table-run-stopped-before-release` (it did not wait for B), B loads 250 orders and owns every `orders` load id, and `customers-load-ids` is the other run's. Mutation `duckdb-one-lock-for-all-tables` makes it wait and turns the step red after the 30 second wait.
- **`overlap-concurrent/race`.** Two full runs start together on an empty database. Checks: each exits 0, the `orders` row counts of the runs add up to 250 (`orders-loaded-once`), and one load id is stored per table.
- **`settle` steps.** After each race, a plain run must exit 0, load `orders` only if no race run did, and leave 250 orders with the first-run cursor.

## Gotchas

- DuckDB cannot run `overlap-subset` or `overlap-concurrent`: the second process fails at connect with a `transient` `IO Error: Could not set lock on file` (see [destination failures](./destination-failures.md)). Its in-process overlap is driven by `overlap-locked` and `cancel-lock` through `--hold-api`, and covered by `packages/duckdb/src/overlap.test.ts` and `packages/duckdb/src/overlap.property.test.ts`, which compare the stored rows and state with the same runs one after another on the memory destination.
- DuckDB creates the state table at connect, under a setup semaphore, and takes the table's semaphore before `BEGIN`, so the lock is held from claim to commit (`packages/duckdb/src/driver.ts`, `locks.ts`). The semaphore has no timeout and exists only inside one process (it is keyed by the database file), which is why the holder must share the process. Mutations `duckdb-no-table-lock` and `duckdb-one-lock-for-all-tables` plant a missing lock and a lock shared by all tables.
- State is one row per table, so no run rebuilds another table's state and state is never merged across tables. A claim that filters with the pre-lock hint instead of the state read under the lock is still possible; mutation `claim-reads-run-start-state` plants it and `overlap-locked` (`waiting-run-saw-holder-cursor`) catches it. `overlap-subset` still catches a destination that touches other tables' rows when it writes one, which mutation `sql-state-write-clears-other-tables` plants in the shared SQL kit (`packages/sql/src/connection.ts`), so it hits SQLite, Postgres and DuckDB. B runs `--only customers` so that it never writes the `orders` row itself.
- `overlap-concurrent` depends on timing: the two runs may or may not collide. A pass does not prove the absence of a race. `overlap-locked` forces the collision deterministically.
- `wait-blocked` counts every session in the database that waits on a lock. Do not run two journeys against one database at the same time.
