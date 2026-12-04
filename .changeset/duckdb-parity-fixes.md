---
"@datatap/duckdb": patch
"datatap": patch
---

`datatap/duckdb` stores an ISO timestamp written in lower case, such as `2026-01-02t03:04:05z`, as the instant it names, like SQLite and Postgres do. Before, DuckDB rejected it and the run failed as `data`.

When a writer outside datatap's lock, such as another connection in your app, commits a conflicting change first, the run's `COMMIT` fails and DuckDB rolls the transaction back itself. `datatap/duckdb` now classifies that failure (`Failed to commit:`) as `transient`, with a hint that says the rerun writes over the other change, and no longer logs a spurious "Rolling back the transaction failed" warning after it.
