# Overlapping runs

Two runs of one pipeline can overlap, for example a cron job that starts before the last one ends, or two jobs that each run some of the pipeline's resources. Each resource re-reads the state under a lock and merges only its own entries, so neither run loses the other's cursor, and rows are never written twice. On Postgres both runs succeed. On SQLite the second writer waits for the write lock (up to `busyTimeoutMs`, 5000 by default) and then succeeds, and nothing is corrupted.

## Sub-features

- `overlap-merge` a run that writes only `customers` after another run committed `orders` keeps the `orders` cursor.
- `overlap-lock` a run that reaches a resource another run holds waits, then sees that run's cursor and loads nothing twice.
- `overlap-fresh` two first runs that start together on an empty database load each record once. Both connect and succeed. On SQLite `connect` runs no SQL, so the one that finds the file locked waits for the other when it claims its first batch (`BEGIN IMMEDIATE`, retried up to `busyTimeoutMs`).

## How to get to it (user POV)

- The app runs the pipeline on a schedule, and a slow run is still going when the next one starts.
- The app runs one resource of a source on one schedule and the whole source on another.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite path, or a Postgres URL from `postgres.sh up`. Each journey uses its own fresh database.

- **Whole journeys.** Run `.agents/skills/verify/scripts/journeys.sh --journey overlap-subset --journey overlap-locked --journey overlap-concurrent --postgres <url>`, and again with `--sqlite <file>`.
- **`overlap-subset/race`.** Run B (`run --only customers`) reads the state, then waits on `/customers` (`serve --hang-customers`). Run A loads both resources against a second server. Then the script calls `/release` and B commits `customers`. Checks: B exits 0 with `customers:loaded:5`; `customers-load-ids` is B's; A exits 0 with `orders:loaded:250` and `orders-state-cursor` still holds A's cursor (`2026-01-01T02:04:00.000Z`, boundary `["[249]","[250]"]`), on both destinations. On SQLite B's transaction opens when it claims its first batch, so B holds no write lock while it waits on `/customers`.
- **`overlap-locked/race`.** Run B loads `customers`, writes one batch of `orders`, and hangs on page 4 with the `orders` transaction open. Run A starts. On Postgres the script waits until A waits on a lock (`wait-blocked`), then releases B. On SQLite A waits at its `customers` lock, because B holds the whole file's write lock, so the script releases B once A's server has served `/customers`. Checks: B loads 250 orders; A exits 0 with `orders:loaded:0` (`waiting-run-saw-holder-cursor`); `orders-load-ids` is only B's. On SQLite A's success proves the wait, since a run that fails at once would exit 1.
- **`overlap-concurrent/race`.** Two full runs start together on an empty database. Checks: each exits 0, the `orders` row counts of the runs add up to 250 (`orders-loaded-once`), and one load id is stored per table.
- **`settle` steps.** After each race, a plain run must exit 0, load `orders` only if no race run did, and leave 250 orders with the first-run cursor.

## Gotchas

- `overlap-subset` is the only journey that catches a state merge built from the run-start snapshot, on both destinations: B commits `customers` after A committed `orders`, so a merge from B's run-start state would drop A's `orders` cursor and fail `orders-state-cursor`. When B also loads `orders`, its tracker restores the `orders` cursor and hides that bug, which is why B runs `--only customers`.
- `overlap-concurrent` depends on timing: the two runs may or may not collide. A pass does not prove the absence of a race. `overlap-locked` forces the collision deterministically.
- `wait-blocked` counts every session in the database that waits on a lock. Do not run two journeys against one database at the same time.
