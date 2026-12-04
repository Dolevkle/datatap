---
"@datatap/sql": minor
"@datatap/sqlite": patch
"@datatap/postgres": patch
---

Add `@datatap/sql`, the kit the SQLite and Postgres destinations now share: the statement builders, a `SqlDialect` and a `SqlDriver` per database, and one transaction state machine. `sqlite()` and `postgres()` keep their options and still return the Promise-based `Destination`, and failures still carry the driver's own error as their cause. A few details change, none that a stored row or a cursor shows. Postgres stamps `updated_at` with the client clock instead of the server's `now()`, adds the columns of a schema change one `ALTER TABLE` at a time inside the same transaction, and opens its transaction when the first table is claimed instead of when the run begins. SQLite writes rows as multi-row `VALUES` batches instead of one prepared statement per row. Both declare the key columns of a `merge` table `NOT NULL` with a `PRIMARY KEY`.
