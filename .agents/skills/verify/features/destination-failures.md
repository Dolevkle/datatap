# Destination failures

When the database fails, `run` rejects with a `RunError` whose `kind`, `retryable` and `hint` say what the app should do, and whose `cause.cause` is still the driver's own error. A bad Postgres password is `auth` and not retryable, a refused Postgres connection is `transient` and retryable, and a SQLite run that waits too long for another run's write lock is `transient` with a hint that names `busyTimeoutMs`.

## Sub-features

- `destination-auth` a wrong Postgres password rejects with kind `auth`, `retryable: false` and a hint about the user and password in the connection string. Every resource is `skipped`, and nothing is stored.
- `destination-refused` a Postgres connection to a closed port rejects with kind `transient`, `retryable: true` and a hint about the server.
- `destination-lock-timeout` on SQLite, a run that waits longer than `busyTimeoutMs` for another run's write lock rejects with kind `transient`, `retryable: true`, a hint that names `busyTimeoutMs`, and the message `database is locked`.

## How to get to it (user POV)

- The app catches `RunError` and decides from `retryable`, `kind` and `hint` whether to retry later or alert someone.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite path, or a Postgres URL from `postgres.sh up`.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey destination-failure --sqlite <file>` or `--postgres <url>`. The journey runs the steps of the destination you pass.
- **SQLite `race`.** Run B loads `customers`, writes one batch of `orders` and hangs on page 4 with the write lock held. Run A runs with `--busy-timeout-ms 300`. Checks: `timed-out-run-exit` is 1, `timed-out-run-kind` is `["transient", true]`, `timed-out-run-hint` names `busyTimeoutMs`, `timed-out-run-outcomes` is `customers:failed`, `orders:skipped`, B loads 250 orders and its load id is the only one in `orders`.
- **SQLite `settle`.** A plain run exits 0 with `orders:loaded:0`.
- **Postgres `auth` and `refused`.** The script reuses the Postgres URL with the password replaced, then with the port replaced by 1. Checks: exit 1, the kind and `retryable` above, the hint, every resource `skipped`, no `customers` or `orders` table, and no stored state.
- **Postgres `recover`.** A plain run loads 250 orders once.
- **By hand.** `run --api <url> --postgres <url with a wrong password>`. The last line is `run-error {...}` with `kind`, `retryable` and `hint`.

## Gotchas

- The SQLite step depends on B holding the lock when A starts. The script waits for `hanging /orders` in B's server log before it starts A.
- A SQLite file that cannot be opened (a missing directory) stays `unknown`: no mapped result code covers it.
- The `--busy-timeout-ms` flag only applies to SQLite.
