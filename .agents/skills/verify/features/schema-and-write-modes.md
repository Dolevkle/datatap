# Schema and write modes

datatap creates tables from the records: nested objects become `parent__child` columns, arrays become JSON, ISO timestamps with a zone in years 1 to 9999 UTC (offsets up to ±15:59) become timestamps and everything else stays text, and every row records the load that wrote it. `write: "replace"` empties the table on each run. `fullRefresh` empties every table it loads, `merge` tables included, and reloads resources with a cursor from their start value.

## Sub-features

- `schema-flatten` `customers.address` becomes `address__city` and `address__zip`.
- `schema-types` `id` bigint, `items` json, `updated_at` timestamp, `_datatap_load_id` text. `id` is the primary key in the stored schema (`id:bigint:pk`) of both tables, but only the `merge` table `orders` gets a `PRIMARY KEY` constraint in the database.
- `write-replace` `customers` has 5 rows from 1 load after any number of runs.
- `full-refresh` `--full-refresh` requests `since=<start>` and reloads all 250 orders.

## How to get to it (user POV)

- The app defines resources without a schema and reads the created tables. It passes `{ fullRefresh: true }` to rebuild from scratch.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, or a Postgres URL from `postgres.sh up`.

- **Whole journey.** Run `.agents/skills/verify/scripts/journeys.sh --journey schema --sqlite <file>`, `--duckdb <file>` or `--postgres <url>`.
- **`schema/first` checks.** Everything `incremental/seed` checks, plus the columns in the `result` line's `create-table` changes and in the stored schema: `customers` is `_datatap_load_id:text`, `id:bigint:pk`, `name:text`, `address__city:text`, `address__zip:text` with write mode `replace`; `orders` is `_datatap_load_id:text`, `id:bigint:pk`, `customer_id:bigint`, `status:text`, `total_cents:bigint`, `items:json`, `updated_at:timestamp` with write mode `merge`.
- **`schema/replace` checks.** A second run: `customers` has 5 rows whose only load id is this run's (replace emptied it), `orders:loaded:0`, and `orders-load-ids` is still the first run's.
- **`schema/full-refresh` checks.** `run --full-refresh`: ten `/orders` requests starting at `since=2026-01-01T00:00:00.000Z`, `orders:loaded:250`, and both tables hold only this run's load id.
- **Native types.** On SQLite, `sqlite3 <file> "select name, type from pragma_table_info('orders')"` shows `id INTEGER`, `items TEXT`, `updated_at TEXT`. On Postgres, `information_schema.columns` shows `bigint`, `jsonb` and `timestamp with time zone`. On DuckDB the dialect (`packages/duckdb/src/dialect.ts`) creates `VARCHAR`, `BIGINT`, `DOUBLE`, `BOOLEAN`, `TIMESTAMPTZ` and `JSON` columns. The journey does not check these.

## Gotchas

- The fixture's record shape is fixed, so this map has no journey for adding a column or for variant columns (`<column>__v_<type>`). Add a `serve` option that changes the record shape before claiming schema evolution works.
- SQLite has no timestamp or JSON type. The engine's schema says `timestamp` and `json` while SQLite stores `TEXT`, which is why the checks read types from the stored schema. Postgres and DuckDB have native types for both, and the timestamp-format check does not run on them.
