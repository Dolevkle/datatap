---
"@datatap/sql": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
"@datatap/duckdb": minor
"datatap": minor
---

Add SQL sources: `sqliteSource` in `datatap/sqlite`, `postgresSource` in `datatap/postgres` and `duckdbSource` in `datatap/duckdb`. Each takes the options of its package's destination and returns a source whose `table(name, { primaryKey, cursor, write, table, pageSize })` is a resource, so a table of one database loads into any destination. With a `cursor`, a run asks the database only for rows at or after the last loaded value. With a `primaryKey`, the table is read in keyset pages of `pageSize` rows (1,000 by default) ordered by the cursor and the key, each page one query, and the run can checkpoint after every full page, so a run that fails or reaches its `deadline` continues after the last stored row. Without a `primaryKey` the table is read in one query and held in memory. A source only runs `SELECT`: it creates no table and takes no lock in the database it reads, and each load opens its own connection and closes it when the load ends, fails or is cancelled.

Values keep their precision. 64-bit integers past 2^53 stay exact, `timestamptz` keeps its microseconds and is typed `timestamp`, `numeric` becomes a number up to 15 significant digits and stays text beyond, JSON objects and arrays are handled like records from an API, and dates and timestamps without a time zone stay the text the database prints. `postgresSource` fails when the session's `DateStyle` is not `ISO`. A row whose cursor column is `NULL` fails a first load without `cursor.start` as a `data` error. A stored position that cannot be read fails as a `data` error that says to run with `restart: true`. Read failures carry the same `kind` and `hint` as the destination of the package: a wrong password or a missing `SELECT` privilege is `auth`, and an unreachable server, a locked SQLite file or a DuckDB file that another process holds is `transient`.

The SQLite hint for a held lock and the Postgres hint for a missing privilege are reworded so that they are true for a source too.
