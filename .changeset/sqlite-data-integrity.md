---
"@datatap/sqlite": patch
---

Fix three data-integrity bugs in the SQLite destination.

- Merge tables declare their primary key columns `NOT NULL`, so SQLite no longer accepts rows with a NULL key. This applies to newly created tables only. Existing tables keep their definition.
- Timestamps are stored as UTC text with six fraction digits (`2026-01-02T01:04:05.000000Z`), so `ORDER BY` returns them in time order whatever offset the source used. Rows written before this change keep their original text.
- Integer values above 2^53, such as a large `bigint` primary key, no longer fail the write. Read them back with `setReadBigInts(true)` (`node:sqlite`) or `safeIntegers()` (`better-sqlite3`) to get exact values.
