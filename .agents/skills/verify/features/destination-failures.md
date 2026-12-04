# Destination failures

When the database fails, `run` rejects with a `RunError` whose `kind`, `retryable` and `hint` say what the app should do, and whose `cause.cause` is still the driver's own error. A bad Postgres password is `auth` and not retryable, a refused Postgres connection or one the server drops mid-run is `transient` and retryable, a SQLite run that waits too long for another run's write lock is `transient` with a hint that names `busyTimeoutMs`, and a DuckDB run whose file another process holds open is `transient` with a hint about the other process.

## Sub-features

- `destination-auth` a wrong Postgres password rejects with kind `auth`, `retryable: false` and a hint about the user and password in the connection string. Every resource is `skipped`, and nothing is stored.
- `destination-refused` a Postgres connection to a closed port rejects with kind `transient`, `retryable: true` and a hint about the server.
- `destination-dropped` a Postgres run whose connection the server ends while the source waits for a page rejects with kind `transient` and a hint about the server, instead of crashing the process with an uncaught `error` event. The resource in progress is `failed` and the earlier one stays loaded.
- `destination-lock-timeout` on SQLite, a run that waits longer than `busyTimeoutMs` for another run's write lock rejects with kind `transient`, `retryable: true`, a hint that names `busyTimeoutMs`, and the message `database is locked`.
- `destination-file-held` on DuckDB, a run that starts while another process has the file open fails at connect with kind `transient`, `retryable: true`, a hint that starts `Another process holds the DuckDB file` and the message `Could not set lock on file`. Both resources are `skipped` and the holder's rows are untouched.

## How to get to it (user POV)

- The app catches `RunError` and decides from `retryable`, `kind` and `hint` whether to retry later or alert someone.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, or a Postgres URL from `postgres.sh up`.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey destination-failure --sqlite <file>`, `--duckdb <file>` or `--postgres <url>`. The journey runs the steps of the destination you pass.
- **SQLite `race`.** Run B loads `customers`, writes one batch of `orders` and hangs on page 4 with the write lock held. Run A runs with `--busy-timeout-ms 300`. Checks: `timed-out-run-exit` is 1, `timed-out-run-kind` is `["transient", true]`, `timed-out-run-hint` names `busyTimeoutMs`, `timed-out-run-outcomes` is `customers:failed`, `orders:skipped`, B loads 250 orders and its load id is the only one in `orders`.
- **DuckDB `held`.** Run B loads `customers`, writes one batch of `orders` and hangs on page 4 with the file open. Run A starts in a second process against the same file and fails at connect. Then the script releases B. Checks: `refused-run-exit` 1, `refused-run-kind` is `["transient", true]`, `refused-run-hint` contains `Another process holds the DuckDB file`, `refused-run-message-names-the-lock` finds `Could not set lock on file`, `refused-run-outcomes` is `customers:skipped`, `orders:skipped`, B exits 0 with `orders:loaded:250`, and `customers` and `orders` carry only B's load id with the first-run cursor. Mutation `duckdb-classify-removed` turns the kind, hint and `retryable` checks red.
- **DuckDB `settle`.** A plain run exits 0 with `orders:loaded:0` (it reads the `held` logs to know B loaded the orders).
- **SQLite `settle`.** A plain run exits 0 with `orders:loaded:0`.
- **Postgres `auth` and `refused`.** The script reuses the Postgres URL with the password replaced, then with the port replaced by 1. Checks: exit 1, the kind and `retryable` above, the hint, every resource `skipped`, no `customers` or `orders` table, and no stored state.
- **Postgres `dropped`.** One run loads `customers`, writes one batch of `orders` and hangs on page 4 with its transaction open. The script runs `drop-idle`, which ends every idle-in-transaction backend in the database with `pg_terminate_backend`, then releases the run. Checks: `dropped-connections` is exactly one, exit 1, kind `transient` with `retryable: true`, the server hint, outcomes `customers:loaded:5`, `orders:failed`, 5 `customers` rows from this run, no `orders` table, and `state-tables` is `["customers"]`. Mutation `postgres-connection-error-unhandled` makes the process die with an uncaught `57P01`, so the kind, hint and outcomes checks fail.
- **Postgres `recover`.** A plain run loads 250 orders once.
- **By hand.** `run --api <url> --postgres <url with a wrong password>`. The last line is `run-error {...}` with `kind`, `retryable` and `hint`.

## Gotchas

- The SQLite step depends on B holding the lock when A starts. The script waits for `hanging /orders` in B's server log before it starts A.
- A SQLite file that cannot be opened (a missing directory) stays `unknown`: no mapped result code covers it.
- The `--busy-timeout-ms` flag only applies to SQLite.
- The DuckDB failure comes from the file lock, taken when the second process calls `connect`, so no resource gets as far as a claim. The holder's process keeps the lock until B closes the file. The classification matches the message `IO Error: Could not set lock on file` (`packages/duckdb/src/failures.ts`); any other DuckDB error stays `unknown` unless a pattern there covers it.
