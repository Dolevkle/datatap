# Incremental merge

A resource with `incremental` and `write: "merge"` sends its stored cursor as `since=`, drops records it already loaded at the boundary timestamp, and upserts changed records by primary key. A run after an API update loads only the changed records and leaves one row per key.

## Sub-features

- `incr-since` the second run requests `since=<stored lastValue>`, not the start value.
- `incr-boundary` records sharing the boundary timestamp (ids 249 and 250) are not loaded twice.
- `incr-upsert` updated records replace their old rows, so the row count stays 250.
- `incr-cursor` the stored `lastValue` and `boundary` move to the newest record.

## How to get to it (user POV)

- The app runs the same pipeline on a schedule, and the API returns records updated since the last run.

## Driving it with verify-pipeline

Preconditions:

- A database that already holds a complete first run (step 2 of `crash-rerun.sh`, or one plain `run`).

- **Update the API.** Run `node examples/verify-pipeline.ts serve --touch 3` and read the URL. Orders 1–3 now have `status: "refunded"` and `updated_at` `2026-06-01T00:0N:00Z`.
- **Run again.** Run `node examples/verify-pipeline.ts run --api <url> --sqlite <file>`. The server logs one request, `served /orders page=1 since=2026-01-01T02:04:00.000Z rows=5`: ids 249 and 250 at the boundary plus ids 1–3. `result` shows `orders` `rowCount` 3.
- **Proof.** `dump` shows `orders` `rows` 250, `distinct_ids` 250, `loads` 2, `sample` ids 1–3 `refunded`, and `state.resources.orders.incremental` with `lastValue` `2026-06-01T00:03:00.000Z` and `boundary` `["[3]"]`.
- **No-change run.** Run once more against a server with `--touch 3`. Expect `rowCount` 0 and an unchanged dump apart from `written`.

## Gotchas

- `crash-rerun.sh` step 3 is this journey. Read `server-3.log` for the `since=` value.
- `rowCount` 3 rather than 5 is correct: the engine dropped the two boundary records. A `rowCount` of 5 is a boundary bug.
- Postgres prints timestamps as `2026-06-01 00:03:00+00` and ids as strings in `sample`. SQLite prints `2026-06-01T00:03:00.000000Z` and numbers. Both are correct.
