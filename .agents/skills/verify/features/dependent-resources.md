# Dependent resources

A REST resource with `parent: { resource, include }` loads the children of each parent record, in parent order, by putting the parent's field in its endpoint path. Every child row carries the included parent field, and the child keeps its own table, transaction and incremental cursor. A rerun asks each parent's endpoint only for children newer than the child's cursor, so it adds no duplicates.

## Sub-features

- `dep-order` the child requests follow the parent's record order, and all pages of one parent come before the next parent.
- `dep-parent-refetch` the parent's endpoint is fetched twice per run: once for the parent resource, once for the child.
- `dep-include` every `notes` row stores its parent's `id` in `_customers_id`.
- `dep-child-cursor` the child sends its own cursor as `since=` on every per-parent request, and stores one cursor for all parents.
- `dep-rollback` a failure on one parent's request rolls back the rows of the parents before it.
- `dep-dropped-parent` a parent record that the parent's `map` drops gets no child request and no child rows.

## How to get to it (user POV)

- The app declares `{ name: "notes", parent: { resource: "customers", include: ["id"] }, endpoint: "customers/{id}/notes", incremental: { ... } }` next to `customers` in `restApi({ resources })`, and runs the pipeline on a schedule.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite path, or a Postgres URL from `postgres.sh up`. The journey runs against the `--notes` source, which has `customers` and `notes` and no `orders`.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey dependent --sqlite <file>` or `--postgres <url>`.
- **`dependent/fail` checks.** The server answers customer 3's notes with a 503 (`server-failed-customer-3`), after customers 1 and 2 were requested page by page (`notes-requests-in-parent-order`: customer 1 pages 1 and 2, customer 2 pages 1 and 2) and the six notes of customers 1 and 2 were already being written in batches of two (`batch-written-before-failure` sees at least one, run with `--batch-size 2`). `customers-requests` is 2: the parent's endpoint was fetched for `customers` and again for `notes`. `outcomes` is `customers:loaded:5`, `notes:failed`, `retryable` is `true`, and `message-names-customer-3` finds `GET .../customers/3/notes ... returned 503`. In the database, `customers` has 5 rows, `notes-table` is `missing` and `state-resources` is `["customers"]`.
- **`dependent/recover` checks.** A clean run requests customers 1 to 5 in order, two pages each, all with `since=2026-01-01T00:00:00.000Z`. `outcomes` is `customers:loaded:5`, `notes:loaded:15`. `notes-rows` and `notes-distinct-ids` are 15, `notes-load-ids` is this run's id, and `notes-carry-parent-id` is 0 (no row whose `_customers_id` differs from `id / 100`, including a missing column). `notes-state-cursor` is `lastValue` `2026-01-01T00:02:00.000Z` with the five boundary ids `[103]` to `[503]`.
- **`dependent/grow` checks.** With `--grow 1` each customer has a newer fourth note. Every customer is asked once with `since=2026-01-01T00:02:00.000Z` (`notes-requests-send-the-child-cursor`, 2 rows each: the boundary note and the new one). `outcomes` has `notes:loaded:5`, `notes-rows` is 20, `notes-load-ids` holds the recover run's id and this run's id, and the cursor is `2026-06-01T00:05:00.000Z` with boundary `[504]`.
- **`dependent/repeat` checks.** Against the same server, every customer is asked with `since=2026-06-01T00:05:00.000Z`: customer 5 answers its boundary note, the others answer nothing. `outcomes` has `notes:loaded:0`, `notes-rows` stays 20, `notes-loads` stays 2 and the cursor does not move.
- **`dependent-drop/run` checks.** On a fresh database, `run --notes --drop-customer 2`. `notes-requests-skip-dropped-customer` sees customers 1, 3, 4 and 5 requested, two pages each, and no request for `/customers/2/notes`. `outcomes` is `customers:loaded:4`, `notes:loaded:12`, `customers-rows` is 4, `notes-rows` is 12 and `notes-carry-parent-id` is 0. The patch `rest-children-of-dropped-parents` proves the journey catches a child that ignores the parent's `map`.
- **By hand.** `serve --grow 1 --fail-notes-of 3`, then `run --notes`. The server prints one `served /customers/N/notes page=P since=... rows=R` line per request.

## Gotchas

- The stored rows alone cannot show a missing `since=` on the child: the engine drops old records at the boundary either way. `notes-requests-send-the-child-cursor` catches it from the server log, and the patch `rest-child-drops-since` proves it does.
- A parent whose children are fetched concurrently also stores the right rows. Only the order of the server log (`notes-requests-in-parent-order`) shows it, and `rest-children-concurrent` proves that too.
- `notes-carry-parent-id` counts child rows whose `_customers_id` does not match their note id. The patch `rest-include-wrong-field` proves it catches an include that reads the wrong parent field.
- `customers` is `write: "replace"`, so each run reloads its 5 rows. The `customers-requests` check counts the parent's endpoint requests (`served /customers rows=5`) from the server log, not rows.
- Step `dependent/fail` runs with `--batch-size 2` so that rows of customers 1 and 2 are written inside the open `notes` transaction before customer 3 fails. With the default 50 nothing would be written yet and the rollback would not be tested.
