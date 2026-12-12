---
"datatap": minor
"@datatap/core": minor
"@datatap/rest": minor
"@datatap/graphql": minor
"@datatap/sql": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
"@datatap/duckdb": minor
"@datatap/mysql": minor
"@datatap/redis": minor
"@datatap/filesystem": minor
"@datatap/clickhouse": minor
---

A `write: "merge"` resource takes `deleted: (record) => boolean`. The exported `Resource` type gains a required `deleted` field, so code that builds a `Resource` object literal instead of calling `resource()` must add it (`deleted: undefined` when the resource deletes nothing). The engine keeps the last record per primary key in each batch, upserts the live ones and calls the new optional `Destination` transaction method `delete(table, keys)` with the deleted keys. A deletion record still moves the cursor and takes part in schema inference. Results gain `deletedCount`, and `memory()` implements `delete`. A resource with `deleted` fails before it loads when its destination has no `delete`. `datatap/rest`, `datatap/graphql` and the SQL sources pass the option on.

The engine and `memory()` now compare a `timestamp` primary key by its instant, as the destinations do, so two spellings of one instant in a batch (`2026-01-01T14:00:00+02:00` and `2026-01-01T12:00:00Z`) are one key: before, both reached the destination, and a row deleted and created again in one batch could end up missing.

The SQLite, Postgres and DuckDB destinations implement `delete`, so a merge resource with `deleted` removes the rows it marks. `@datatap/sql` gains `deleteRows`, which `sqlConnection` runs through the driver's `execute`. `SqliteTableOptions`, `PostgresTableOptions` and `DuckdbTableOptions` give `deleted` a typed row, `SourceRow`, which `@datatap/core` now exports (`@datatap/sql` re-exports it).

The MySQL destination implements `delete`, so a `merge` resource with a `deleted` function removes rows from MySQL. A deletion is staged with the rows, and the commit deletes the staged keys and copies the live rows in the same transaction as the state write. Within one transaction the last `upsert` or `delete` of a key wins. `MysqlTableOptions` accepts `deleted` on a merge table.

The Redis destination implements `delete`, so a `merge` resource with `deleted` removes its rows. A deletion is staged beside the rows as a tombstone, and the commit script removes the key and its index entry in the same run that writes the state, so a rollback or a lost reply never leaves a half-applied deletion. A key function in an `entry()` must read only primary-key columns for a table that deletes, otherwise the delete fails with a `data` error that names the column.

A table without an `entry` now builds a timestamp key part from the UTC text of the value (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), the form the row's JSON already stores, so two spellings of one instant are one key and a deletion reaches a row written with another spelling. A table keyed on a timestamp column without an `entry` writes its rows under the new key on its next run; run it once with `fullRefresh: true` to drop the rows cached under the old spelling.

The filesystem destination implements `delete`, so a `write: "merge"` resource with `deleted` loads into JSON Lines and Parquet files on a local directory or S3. A deleted key joins the merge key map as a tombstone: the commit's copy-on-write rewrite drops its row from the committed file that holds it and from the run's own files, and a file with no row left leaves the manifest. A run that only deletes still rewrites, writes the state object and cleans up.

The ClickHouse destination supports `deleted`. A delete is written into the run's stage as a row flagged deleted, so the partition move that applies the commit applies the deletions too, and a run that dies after recording its commit is still finished exactly once by the next run. New `merge` tables are `ReplacingMergeTree(_datatap_version, _datatap_deleted)` and have those two columns after their own; read them with `FINAL`, which leaves out deleted keys. A `merge` table created by an earlier version cannot hold deleted rows: upserts into it keep working, and a delete into it fails with a `data` error that says to run once with `fullRefresh: true`, which reloads the table into one rebuilt with the new engine.

A field that maps to `_datatap_deleted`, `_datatap_version` or `_datatap_stage_row` now fails the run with a `DataError` before it loads, as `_datatap_load_id` already did, because the MySQL stage and ClickHouse `merge` tables add columns of those names.

Upgrade every process that writes a ClickHouse table before the `fullRefresh` run that rebuilds it: a datatap release without deletes ignores the rebuild a marker records and leaves the table on its old engine. The rebuild creates the table again from the schema datatap stored, so a TTL, index, projection, codec or setting added to the table by hand is gone afterwards, also for a `merge` resource that never deletes; add it again after that run.
