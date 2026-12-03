---
"@datatap/core": patch
"@datatap/postgres": patch
---

Read every timestamp as the instant it names, and only type as `timestamp` what every destination can store.

- A timestamp with a space instead of `T` and a year before 100, such as `0050-01-01 00:00:00Z`, was read as 1950 by `Date.parse` in Node and Bun. datatap now reads timestamps from their fields, so it keeps the year in schema inference and cursor order.
- A string is a `timestamp` only from year 1, with a UTC offset up to ±15:59, and before the year 10000 in UTC. Postgres refused `0000-01-01T00:00:00Z` and offsets of ±16:00 and more, so the resource failed, and SQLite wrote `9999-12-31T23:59:59-01:00` as `+010000-01-01T00:59.000000Z`. Such values are now stored unchanged as `text`. A `Date` follows the same rule and outside it is stored as its ISO text.
- Postgres rounded a seventh digit of a fraction of a second, where datatap's cursor and SQLite drop it. `datatap/postgres` now drops digits past microseconds too, so both destinations store the instant the cursor compares.
