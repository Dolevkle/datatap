# Schema and write modes

datatap creates tables from the records: nested objects become `parent__child` columns, arrays become JSON, ISO timestamps become timestamps, and every row records the load that wrote it. `write: "replace"` empties the table on each run, and `fullRefresh` reloads incremental resources from their start value.

## Sub-features

- `schema-flatten` `customers.address` becomes `address__city` and `address__zip`.
- `schema-types` `id` bigint (primary key), `items` json, `updated_at` timestamp, `_datatap_load_id` text.
- `write-replace` `customers` has 5 rows from 1 load after any number of runs.
- `full-refresh` `--full-refresh` requests `since=<start>` and reloads all 250 orders.

## How to get to it (user POV)

- The app defines resources without a schema and reads the created tables. It passes `{ fullRefresh: true }` to rebuild from scratch.

## Driving it with verify-pipeline

Preconditions:

- A database that holds a complete run.

- **Inspect types.** On a first run, the `result` line's `schemaChanges` lists each `create-table` with its column names and types. On SQLite, `sqlite3 <file> "select name, type from pragma_table_info('orders')"` shows `id INTEGER`, `items TEXT`, `updated_at TEXT`. On Postgres, query `information_schema.columns` for the run's schema: expect `bigint`, `jsonb` and `timestamp with time zone`.
- **Replace.** Run the pipeline twice. `dump` shows `customers` `rows` 5 and `loads` 1 each time.
- **Full refresh.** Run `node examples/verify-pipeline.ts run --api <url> --sqlite <file> --full-refresh`. The server logs `since=2026-01-01T00:00:00.000Z` on page 1. `result` shows `orders` `rowCount` 250. `dump` shows `orders` `loads` 1.

## Gotchas

- The fixture's record shape is fixed, so this map has no journey for adding a column or for variant columns (`<column>__v_<type>`). Add a `serve` option that changes the record shape before claiming schema evolution works.
- SQLite has no timestamp or JSON type. The engine's schema says `timestamp` and `json` while SQLite stores `TEXT`. Read the types from `schemaChanges` or the dumped state, not from SQLite.
