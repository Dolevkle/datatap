---
"@datatap/clickhouse": minor
"datatap": minor
---

Add `@datatap/clickhouse` and the `datatap/clickhouse` subpath, a ClickHouse destination on `@clickhouse/client`, which you install only if you load into ClickHouse. `clickhouse({ url })` connects and `clickhouse({ client })` uses a client you own and never closes. ClickHouse has no transactions, so a run writes to a staging table and its commit records the new state with an atomic `CREATE TABLE` and then moves the staged rows into the table with one partition move. A run that dies leaves no visible row, a run that dies after recording its commit is finished by the next run of that table, and two runs of one table never duplicate or lose rows: the second to commit fails with a `transient` error. `merge` tables are `ReplacingMergeTree`, so read them with `FINAL`. Timestamps are stored as UTC text (`YYYY-MM-DDTHH:MM:SS.ffffffZ`) so that years 1 to 9999 round trip, and doubles round trip exactly. Refused connections, timeouts, missing tables and Keeper or overload errors are classified as `transient`, wrong credentials and a read-only user as `auth`, and values ClickHouse cannot parse as `data`.
