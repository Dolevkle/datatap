---
"@datatap/core": patch
"@datatap/postgres": patch
---

Stop silently losing fields when column names collide, and stop merging by a stale primary key.

- **Breaking:** table, column and primary key names keep their Unicode letters and digits (`имя` stays `имя`, `café` stays distinct from `cafè`) instead of losing them. Any name with non-ASCII characters now maps to a new name: a field that used to land in `caf` now lands in `café`, and a table that used to be `caf` is now `café`. Data already loaded stays in the old table or column, and new rows go to the new one. An existing `merge` table whose primary key had such a name fails with the primary-key-change error below; drop the table (or rename its key column) to continue.
- Two fields of one record that normalize to the same column, such as `fooBar` and `foo_bar`, now fail the run with a `DataError` naming both fields, instead of one overwriting the other.
- Changing `primaryKey` on an existing `merge` table now fails the run with a `DataError` that says to drop the table, instead of upserting by the old key.
- Postgres shortens identifiers to 63 UTF-8 bytes rather than 63 characters, matching Postgres's own limit for non-ASCII names.
