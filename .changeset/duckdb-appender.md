---
"@datatap/duckdb": patch
"@datatap/sql": patch
---

DuckDB writes rows through its Appender instead of one bound parameter per cell, which makes loads into DuckDB much faster (about 10 times for a 100,000-row load). `SqlDriver` gains a required `write` member for first-party drivers.
