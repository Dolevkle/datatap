---
"@datatap/duckdb": patch
"datatap": patch
---

`datatap/duckdb` stores an ISO timestamp written in lower case, such as `2026-01-02t03:04:05z`, as the instant it names, like SQLite and Postgres do. Before, DuckDB rejected it and the run failed as `data`.
