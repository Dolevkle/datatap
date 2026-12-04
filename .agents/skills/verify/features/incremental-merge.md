# Incremental merge

A resource with `cursor: { field, param, start }` and `write: "merge"` sends its stored cursor as `cursor.param`, in the query string for a GET resource and as a top-level JSON body key for a POST resource. It drops records it already loaded at the boundary timestamp, and upserts changed records by primary key. A run after an API update loads only the changed records and leaves one row per key. The `incremental` journey drives the GET form, and the `search` journey ([POST endpoints and OAuth2](./post-and-oauth2.md)) drives the POST form.

## Sub-features

- `incr-since` the second run requests `since=<stored cursor value>`, not the start value.
- `incr-boundary` records sharing the boundary timestamp (ids 249 and 250) are not loaded twice.
- `incr-upsert` updated records replace their old rows, so the row count stays 250.
- `incr-cursor` the stored cursor `value` and `boundary` move to the newest record.

## How to get to it (user POV)

- The app runs the same resources on a schedule, and the API returns records updated since the last run.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, or a Postgres URL from `postgres.sh up`. The journey seeds its own first run.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey incremental --sqlite <file>`, `--duckdb <file>` or `--postgres <url>`.
- **`incremental/seed` checks.** Ten `/orders` requests, the first `page=1 since=2026-01-01T00:00:00.000Z rows=25`, and 250 orders stored once.
- **`incremental/touch` checks.** The server runs with `--touch 3`: orders 1–3 get `status: "refunded"` and `updated_at` `2026-06-01T00:0N:00Z`. `orders-requests` is exactly `page=1 since=2026-01-01T02:04:00.000Z rows=5` (ids 249 and 250 at the boundary plus ids 1–3). `outcomes` has `orders:loaded:3`. `orders-rows` and `orders-distinct-ids` stay 250, `orders-load-ids` holds the seed's and this run's load ids, `refunded-ids` is `[1,2,3]`, and `orders-state-cursor` is `value` `2026-06-01T00:03:00.000Z` with boundary `["[3]"]`.
- **`incremental/repeat` checks.** Against the same `--touch 3` server: one request `page=1 since=2026-06-01T00:03:00.000Z rows=1`, `orders:loaded:0`, still two load ids and the same cursor.

## Gotchas

- `rowCount` 3 rather than 5 is correct: the engine dropped the two boundary records. `outcomes` fails with `orders:loaded:5` on a boundary bug.
- The stored rows alone cannot show a missing `since=`: the engine filters old records either way. `orders-requests` catches it from the server log.
- Postgres and DuckDB print their native timestamps as `2026-06-01 00:03:00+00` and SQLite as `2026-06-01T00:03:00.000000Z`. The checks compare instants, and only on SQLite also check the six-digit UTC format the destination documents (`sqliteTimestamps` in `verify/checker.ts`). Postgres and DuckDB store native `timestamptz` / `TIMESTAMPTZ` columns, so there is no text format to check.
