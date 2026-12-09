---
"@datatap/sql": patch
"@datatap/sqlite": patch
"@datatap/postgres": patch
"@datatap/duckdb": patch
---

`sqliteSource`, `postgresSource` and `duckdbSource` no longer return the `_datatap_load_id` column of a table that datatap loaded. Reading such a table failed with a `data` error, because the engine reserves that column for the load id of the run that writes the row. A table saved by one run can now be the source of the next.
