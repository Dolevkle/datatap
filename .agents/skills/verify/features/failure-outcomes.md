# Failure outcomes

When the API fails partway through a resource, `run` rejects with a `RunError` that says whether a later run can succeed and lists every resource as `loaded`, `failed` or `skipped`. Earlier resources stay committed, and the failed resource leaves no rows and no cursor.

## Sub-features

- `fail-runerror` the run exits 1 and prints `run-error` with the failing URL and status in `message`.
- `fail-retryable` a 503 gives `retryable: true`.
- `fail-outcomes` `customers` is `loaded` with its row count, and `orders` is `failed`.
- `fail-rollback` the database has no `orders` table and no `orders` cursor.

## How to get to it (user POV)

- The app catches `RunError` from `datatap({ destination }).run()` and decides from `retryable` and `resources` whether to schedule a retry.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, or a Postgres URL from `postgres.sh up`.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey failure --sqlite <file>`, `--duckdb <file>` or `--postgres <url>`.
- **`failure/fail` checks.** The server answers `/orders` page 3 with a 503 (`server-failed-page-3`), after pages 1 and 2 filled one batch (`batch-written-before-failure`). `run-exit` is 1, `retryable` is `true`, `outcomes` is `customers:loaded:5`, `orders:failed`, `message-names-503` finds `returned 503 Service Unavailable`, and `message-names-url` finds `GET http://127.0.0.1:<port>/orders?...page=3 ` in the message. In the database, `customers` has 5 rows, `orders-table` is `missing`, and `state-tables` is `["customers"]`.
- **`failure/recover` checks.** A clean run loads 250 orders once with the first-run cursor.
- **By hand.** `serve --fail-on-page 3`, then `run`. The last line is `run-error {...}` and the exit code is 1.

## Gotchas

- The harness sets `retry: { maxRetries: 0 }`. With retries on, the 503 would be retried, and the run would fail only after backoff.
- A crash (SIGKILL) and an API failure end in the same stored state, but only the API failure calls `rollback` and produces a `RunError`. This is the journey that catches a rollback that commits.
