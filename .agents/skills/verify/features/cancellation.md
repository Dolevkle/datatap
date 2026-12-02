# Cancellation

An app cancels a run by aborting the `signal` it passed to `run(target, { signal })`. The run rejects with a `RunError` whose message is `Pipeline "<name>" was cancelled.` and whose `retryable` is `true`. Resources that finished earlier stay committed, the resource in progress rolls back, and resources after it are skipped. A run that is waiting for another run's lock stops waiting at once instead of after that run commits.

## Sub-features

- `cancel-abort` a run cancelled while its source waits for a page exits 1 with the cancelled message, keeps `customers`, and leaves no `orders` rows or cursor.
- `cancel-prompt` the cancelled run finishes before the hanging page is answered, so cancellation does not wait for the source.
- `cancel-lock-wait` a run cancelled while it waits on another run's lock finishes before that run commits, and the holder still commits all 250 orders.

## How to get to it (user POV)

- The app wires `SIGTERM` or a request timeout to an `AbortController` and passes `controller.signal` to `run`. The harness does exactly this: `run` aborts its signal on `SIGTERM`.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite path, or a Postgres URL from `postgres.sh up`. Each journey uses its own fresh database.

- **Whole journeys.** Run `.agents/skills/verify/scripts/journeys.sh --journey cancel --journey cancel-lock --postgres <url>`, and again with `--sqlite <file>`.
- **`cancel/abort`.** `serve --hang-on-page 4`, then `run`. When the server logs `hanging /orders page=4`, the script sends `SIGTERM` to the run and waits up to 30 seconds for its `run-error` line. It writes `stopped-before-release` or `still-running-at-release` to `cancel-abort.release.log`, then calls `/release`. Checks: `run-exit` is 1 with the cancelled message, `run-stopped-before-release`, `run-outcomes` is `customers:loaded:5`, `orders:failed`, `batch-written-before-cancel`, `retryable` is `true`, `customers` has 5 rows from this run, `orders-table` is `missing`, and `state-resources` is `["customers"]`.
- **`cancel/rerun`.** A clean run loads 250 orders once with the first-run cursor (the same checks as `crash/rerun`).
- **`cancel-lock/race`.** Run B loads `customers`, writes one batch of `orders` and hangs on page 4 with the `orders` lock held. Run A starts against a second server. On Postgres the script waits until A waits on a lock (`wait-blocked`), sends `SIGTERM` to A, records whether A finished before B is released, then releases B. Checks: `waiting-run-exit` is 1 with the cancelled message, `waiting-run-stopped-before-release`, B loads 250 orders, and `orders-load-ids` is only B's. On Postgres `waiting-run-outcomes` is `customers:loaded:5`, `orders:failed` and `customers-load-ids` is A's. On SQLite B holds the file's write lock, so A waits at its `customers` lock (`--busy-timeout-ms 60000`, so the wait outlasts the release): `waiting-run-outcomes` is `customers:failed`, `orders:skipped`, and `customers-load-ids` is B's. The script sends `SIGTERM` once A's server has served `/customers`.
- **`cancel-lock/settle`.** A plain run exits 0 with `orders:loaded:0` and leaves 250 orders with the first-run cursor.
- **By hand.** Start `run` in the background, then `kill -TERM <pid>`. The last line is `run-error {...}` and the exit code is 1. Use `kill -TERM`, not `kill -9`: SIGKILL is a crash, which [crash recovery](./crash-recovery.md) covers.

## Gotchas

- The engine fails the run as soon as the signal fires, but the process exits only after the open transaction rolls back. On Postgres a rollback cannot run while the connection waits on a lock, so a destination that ignores the interrupted lock wait shows up as `still-running-at-release`, not as a wrong message.
- On SQLite the lock wait is a retry timer, so an interrupted wait is what `waiting-run-stopped-before-release` proves. The script cannot see that A has started waiting, only that its source has answered, so a `SIGTERM` that lands before the first lock attempt still ends in the same state.
- `stop_run` in `journeys.sh` waits at most 30 seconds. A FAIL on `*-stopped-before-release` after a long pause means the run kept waiting until `/release`.
