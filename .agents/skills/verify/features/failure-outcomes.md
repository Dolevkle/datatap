# Failure outcomes

When the API fails partway through a resource, `run` rejects with a `RunError` that says whether a later run can succeed and lists every resource as `loaded`, `failed` or `skipped`. Earlier resources stay committed, and the failed resource leaves no rows and no cursor.

## Sub-features

- `fail-runerror` the run exits 1 and prints `run-error` with the failing URL and status in `message`.
- `fail-retryable` a 503 gives `retryable: true`.
- `fail-outcomes` `customers` is `loaded` with its row count, and `orders` is `failed`.
- `fail-rollback` the database has no `orders` table and no `orders` cursor.

## How to get to it (user POV)

- The app catches `RunError` from `pipeline.run()` and decides from `retryable` and `resources` whether to schedule a retry.

## Driving it with verify-pipeline

Preconditions:

- An empty SQLite path, or a Postgres URL with a fresh `--schema`.

- **Inject a failure.** Run `node examples/verify-pipeline.ts serve --fail-on-page 3` and read the URL.
- **Run.** Run `node examples/verify-pipeline.ts run --api <url> --sqlite <file>`. The exit code is 1. The server logs pages 1 and 2, then `failing /orders page=3 ... status=503`.
- **Error shape.** The last line is `run-error` with `"retryable":true`, `customers` `"status":"loaded"` with `"rowCount":5`, and `orders` `"status":"failed"`. `message` contains `returned 503 Service Unavailable: verify harness: injected failure`.
- **Proof.** `dump` shows `customers` 5 rows, `"orders": "missing"`, and `state.resources` without `orders`.
- **Recovery.** Restart `serve` without `--fail-on-page` and run again. `orders` loads 250 rows.

## Gotchas

- The harness sets `retry: { maxRetries: 0 }`. With retries on, the 503 would be retried, and the run would fail only after backoff.
- A crash (SIGKILL) and an API failure end in the same stored state, but only the API failure produces a `RunError`. Use [crash recovery](./crash-recovery.md) for the crash.
