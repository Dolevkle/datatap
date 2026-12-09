---
"@datatap/mysql": minor
"datatap": minor
"@datatap/sql": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
"@datatap/duckdb": patch
---

Add `@datatap/mysql` and the `datatap/mysql` subpath: a MySQL destination (`mysql({ uri })` or `mysql({ pool })`, with an optional `database`) and a source (`mysqlSource`) on `mysql2`, an optional peer dependency you install only when you use MySQL. It needs MySQL 8.0.19 or later and is tested on 8.4. MySQL commits implicitly on `CREATE TABLE` and `ALTER TABLE`, so a run writes its rows to a temporary table on its own connection, and the commit adds the missing columns, then moves the rows and the state in one transaction. A run that fails, is cancelled or is killed before its commit leaves the table, its columns and its state as they were. Runs of one table wait for each other on a `GET_LOCK` that a cancelled wait releases at once, and runs of different tables do not wait. Types are `BIGINT`, `DOUBLE`, `BOOLEAN`, `DATETIME(6)` in UTC, `JSON` and `LONGTEXT`, and a `text` primary key is a binary-collated `VARCHAR(255)`. Refused or dropped connections are classified as `transient`, rejected credentials and missing privileges as `auth`, and values the database rejects as `data`. A merge into an existing table needs a `PRIMARY KEY` or `UNIQUE` index on exactly the merge key, and fails with a hint otherwise. A server with `sql_require_primary_key` loads into tables that have a primary key, and a table datatap would create without one fails with a hint. `mysql({ pool })` gives each connection back with the session settings it found, without resetting it. `mysqlSource` returns binary columns as `\x<hex>` text and pages through binary keys and cursors by their bytes, reads a `FLOAT` as the exact value it stores, and returns a `TIMESTAMP` with a `+00:00` offset.

`@datatap/sql` gains the dialect hooks the new package needs (`onConflict`, `stateText`, `keyTypes`, `nullsFirst`), `temporary` and `extra` options on `createTable`, an exported `conflictClause`, and an optional `reading` on `SqlReader` that lets a reader choose the select list and wrap the placeholder of each key column. The SQLite, Postgres and DuckDB dialects supply the hooks with the SQL they already sent, so their statements do not change.
