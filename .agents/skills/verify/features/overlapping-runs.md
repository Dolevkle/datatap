# Overlapping runs

Two runs of one pipeline can overlap, for example a cron job that starts before the last one ends, or two jobs that each run some of the pipeline's resources. Each resource re-reads the state under a lock and merges only its own entries, so neither run loses the other's cursor, and rows are never written twice. On Postgres both runs succeed. On SQLite the second writer fails at once with `database is locked`, and nothing is corrupted.

## Sub-features

- `overlap-merge` a run that writes only `customers` after another run committed `orders` keeps the `orders` cursor.
- `overlap-lock` a run that reaches a resource another run holds waits, then sees that run's cursor and loads nothing twice.
- `overlap-fresh` two first runs that start together on an empty database load each record once. On Postgres both connect and succeed. On SQLite one of them may fail with `database is locked`, even at `connect`.

## How to get to it (user POV)

- The app runs the pipeline on a schedule, and a slow run is still going when the next one starts.
- The app runs one resource of a source on one schedule and the whole source on another.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite path, or a Postgres URL from `postgres.sh up`. Each journey uses its own fresh database.

- **Whole journeys.** Run `.agents/skills/verify/scripts/journeys.sh --journey overlap-subset --journey overlap-locked --journey overlap-concurrent --postgres <url>`, and again with `--sqlite <file>`.
- **`overlap-subset/race`.** Run B (`run --only customers`) reads the state, then waits on `/customers` (`serve --hang-customers`). Run A loads both resources against a second server. Then the script calls `/release` and B commits `customers`. Checks: B exits 0 with `customers:loaded:5`; `customers-load-ids` is B's; on Postgres A exits 0 and `orders-state-cursor` still holds A's cursor (`2026-01-01T02:04:00.000Z`, boundary `["[249]","[250]"]`). On SQLite A always fails with `database is locked` at its first `BEGIN IMMEDIATE`, because B opened its `customers` transaction before fetching and holds the write lock during the hang. Then `orders-table` must be `missing` and the state must have no `orders` entry.
- **`overlap-locked/race`.** Run B loads `customers`, writes one batch of `orders`, and hangs on page 4 with the `orders` transaction open. Run A starts. On Postgres the script waits until A waits on a lock (`wait-blocked`), then releases B. Checks: B loads 250 orders; A exits 0 with `orders:loaded:0` (`waiting-run-saw-holder-cursor`); `orders-load-ids` is only B's. On SQLite A fails with `database is locked` instead.
- **`overlap-concurrent/race`.** Two full runs start together on an empty database. Checks: each exits 0 on Postgres (or fails with `database is locked` on SQLite), at least one succeeds, the `orders` row counts of the runs add up to 250 (`orders-loaded-once`), and one load id is stored per table.
- **`settle` steps.** After each race, a plain run must exit 0, load `orders` only if no race run did, and leave 250 orders with the first-run cursor.

## Gotchas

- On Postgres, `overlap-subset` is the only journey that catches a state merge built from the run-start snapshot. On SQLite run A never commits `orders`, so the journey cannot catch it there. When B also loads `orders`, its tracker restores the `orders` cursor and hides that bug, which is why B runs `--only customers`.
- `overlap-concurrent` depends on timing: the two runs may or may not collide. A pass does not prove the absence of a race. `overlap-locked` forces the collision deterministically.
- `wait-blocked` counts every session in the database that waits on a lock. Do not run two journeys against one database at the same time.
