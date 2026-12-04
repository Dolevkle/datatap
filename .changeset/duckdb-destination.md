---
"@datatap/duckdb": minor
"datatap": minor
---

Add `@datatap/duckdb` and the `datatap/duckdb` subpath, a DuckDB destination on `@duckdb/node-api`, which you install only if you load into DuckDB. `duckdb({ path })` opens or creates a database file and `duckdb({ instance })` writes to a `DuckDBInstance` you own. Columns get native types (`BIGINT`, `DOUBLE`, `BOOLEAN`, `TIMESTAMPTZ`, `JSON`, `VARCHAR`), `merge` upserts by `primaryKey`, schema changes run inside the load transaction, and the sync state is queryable `JSON` in `_datatap_state`. DuckDB fails a conflicting transaction instead of waiting for it, so the destination takes an in-process lock for each table before it begins: runs of one table wait for each other and filter with the cursor the first one committed, and runs of different tables or databases never wait. A second process on the same file fails with a `transient` error, because DuckDB lets one process write a file. Conflicts, a locked file, a file that cannot be written, a read-only database and rejected values are classified as `transient`, `auth` and `data`.
