# Destination failures

When the destination fails, `run` rejects with a `RunError` whose `kind`, `retryable` and `hint` say what the app should do, and whose `cause.cause` is still the driver's own error. A bad Postgres password is `auth` and not retryable, a refused Postgres connection or one the server drops mid-run is `transient` and retryable, a SQLite run that waits too long for another run's write lock is `transient` with a hint that names `busyTimeoutMs`, a DuckDB run whose file another process holds open is `transient` with a hint about the other process, a local filesystem run blocked by a state `.lock` file is `transient` after deleting its staged files, and an S3 run targeting a missing bucket (`data`, not retryable) or closed endpoint (`transient`, retryable) classifies the storage failure.

## Sub-features

- `destination-auth` a wrong Postgres password rejects with kind `auth`, `retryable: false` and a hint about the user and password in the connection string. Every resource is `skipped`, and nothing is stored.
- `destination-refused` a Postgres connection to a closed port rejects with kind `transient`, `retryable: true` and a hint about the server.
- `destination-dropped` a Postgres run whose connection the server ends while the source waits for a page rejects with kind `transient` and a hint about the server, instead of crashing the process with an uncaught `error` event. The resource in progress is `failed` and the earlier one stays loaded.
- `destination-lock-timeout` on SQLite, a run that waits longer than `busyTimeoutMs` for another run's write lock rejects with kind `transient`, `retryable: true`, a hint that names `busyTimeoutMs`, and the message `database is locked`.
- `destination-file-held` on DuckDB, a run that starts while another process has the file open fails at connect with kind `transient`, `retryable: true`, a hint that starts `Another process holds the DuckDB file` and the message `Could not set lock on file`. Both resources are `skipped` and the holder's rows are untouched.
- `destination-filesystem-locked` on a local filesystem directory, a pre-existing `_datatap/customers.json.lock` causes `customers` to fail at state write with kind `transient`, `retryable: true` and a hint naming `delete the .lock file`; the run deletes its uploaded file, skips `orders` and leaves no stray files.
- `destination-s3-no-bucket` on S3, a missing bucket fails `customers` at state read with kind `data`, `retryable: false` and a hint containing `bucket does not exist`, skips `orders` and leaves no stray files.
- `destination-s3-unreachable` on S3, a closed endpoint port fails `customers` at state read with kind `transient`, `retryable: true` and a hint containing `S3 could not be reached`, skips `orders` and leaves no stray files.

## How to get to it (user POV)

- The app catches `RunError` and decides from `retryable`, `kind` and `hint` whether to retry later or alert someone.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`).

- **Whole journey.** Run `verify/scripts/journeys.sh --journey destination-failure --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`. The journey runs the steps of the destination you pass.
- **SQLite `race`.** Run B (`--no-checkpoints`, so it keeps its transaction open) loads `customers`, writes one batch of `orders` and hangs on page 4 with the write lock held. Run A runs with `--busy-timeout-ms 300`. Checks: `timed-out-run-exit` is 1, `timed-out-run-kind` is `["transient", true]`, `timed-out-run-hint` names `busyTimeoutMs`, `timed-out-run-outcomes` is `customers:failed`, `orders:skipped`, B loads 250 orders and its load id is the only one in `orders`.
- **DuckDB `held`.** Run B loads `customers`, writes one batch of `orders` and hangs on page 4 with the file open. Run A starts in a second process against the same file and fails at connect. Then the script releases B. Checks: `refused-run-exit` 1, `refused-run-kind` is `["transient", true]`, `refused-run-hint` contains `Another process holds the DuckDB file`, `refused-run-message-names-the-lock` finds `Could not set lock on file`, `refused-run-outcomes` is `customers:skipped`, `orders:skipped`, B exits 0 with `orders:loaded:250`, and `customers` and `orders` carry only B's load id with the first-run cursor. DuckDB error classification is single-process logic covered by Vitest and Stryker (`vp run mutate`).
- **DuckDB `settle`.** A plain run exits 0 with `orders:loaded:0` (it reads the `held` logs to know B loaded the orders).
- **SQLite `settle`.** A plain run exits 0 with `orders:loaded:0`.
- **Postgres `auth` and `refused`.** The script reuses the Postgres URL with the password replaced, then with the port replaced by 1. Checks: exit 1, the kind and `retryable` above, the hint, every resource `skipped`, no `customers` or `orders` table, and no stored state.
- **Postgres `dropped`.** One run (`--no-checkpoints`) loads `customers`, writes one batch of `orders` and hangs on page 4 with its transaction open. The script runs `drop-idle`, which ends every idle-in-transaction backend in the database with `pg_terminate_backend`, then releases the run. Checks: `dropped-connections` is exactly one, exit 1, kind `transient` with `retryable: true`, the server hint, outcomes `customers:loaded:5`, `orders:failed`, 5 `customers` rows from this run, no `orders` table, and `state-tables` is `["customers"]`. Mutation `postgres-connection-error-unhandled` makes the process die with an uncaught `57P01`, so the kind, hint and outcomes checks fail.
- **Postgres `recover`.** A plain run loads 250 orders once.
- **Filesystem `locked` and `recover`.** The script creates `_datatap/customers.json.lock`, runs the pipeline, checks `locked`, removes the lock file, and runs `recover`. Checks for `locked`: `run-exit` 1, `run-kind` `["transient", true]`, `run-hint` contains `delete the .lock file`, `run-outcomes` is `customers:failed`, `orders:skipped`, `customers` and `orders` missing, `state` missing, and `no-stray-files` is `[]` (the staged `customers` file uploaded before the lock check was removed). Mutation `filesystem-locked-keeps-files` leaves the uploaded file behind and turns `no-stray-files` red. `recover` loads 5 customers and 250 orders with `no-stray-files`.
- **S3 `no-bucket`, `unreachable` and `recover`.** The script runs once against `<bucket>-missing`, once against `http://127.0.0.1:1`, then against the real bucket. Checks for `no-bucket`: `run-exit` 1, `run-kind` `["data", false]`, `run-hint` contains `bucket does not exist`, `run-outcomes` `customers:failed`, `orders:skipped`, nothing stored, and `no-stray-files`. Checks for `unreachable`: `run-exit` 1, `run-kind` `["transient", true]`, `run-hint` contains `S3 could not be reached`, `run-outcomes` `customers:failed`, `orders:skipped`, nothing stored, and `no-stray-files`. `recover` loads 5 customers and 250 orders with `no-stray-files`.
- **By hand.** `run --api <url> --postgres <url with a wrong password>`. The last line is `run-error {...}` with `kind`, `retryable` and `hint`.

## Gotchas

- The SQLite step depends on B holding the lock when A starts. The script waits for `hanging /orders` in B's server log before it starts A.
- A SQLite file that cannot be opened (a missing directory) stays `unknown`: no mapped result code covers it.
- The `--busy-timeout-ms` flag only applies to SQLite.
- The DuckDB failure comes from the file lock, taken when the second process calls `connect`, so no resource gets as far as a claim. The holder's process keeps the lock until B closes the file. The classification matches the message `IO Error: Could not set lock on file` (`packages/duckdb/src/failures.ts`); any other DuckDB error stays `unknown` unless a pattern there covers it.
- The filesystem destination has a no-op `connect`, so storage failures never mark every resource `skipped` the way Postgres `auth`/`refused` or DuckDB `held` do. On S3, `no-bucket` and `unreachable` fail on `customers`' state read; on a local directory, `locked` reads no state file, stages and completes the `customers` data file, hits `StateLocked` on `customers`' state write at commit, and deletes the uploaded data file before failing `customers` and skipping `orders`.
- ClickHouse runs `auth` (the URL with a wrong password: kind `auth`, not retryable, hint about the user or password) and `refused` (port 1: kind `transient`, retryable, hint about the server). Both skip `orders` and leave no table, no marker and no stage. There is no `dropped` step: the harness has no way to end a ClickHouse HTTP connection between two statements the way `drop-idle` ends a Postgres backend.
