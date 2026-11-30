---
"@datatap/core": patch
"@datatap/postgres": patch
---

Stop silently losing fields when column names collide, and stop merging by a stale primary key.

- Field names keep their Unicode letters and digits (`имя` stays `имя`, `café` stays distinct from `cafè`) instead of collapsing to `_`. Existing tables get new columns under the new names; old `_` columns are left in place.
- Two fields of one record that normalize to the same column, such as `fooBar` and `foo_bar`, now fail the run with a `DataError` naming both fields, instead of one overwriting the other.
- Changing `primaryKey` on an existing `merge` table now fails the run with a `DataError` that says to drop the table, instead of upserting by the old key.
- Postgres shortens identifiers to 63 UTF-8 bytes rather than 63 characters, matching Postgres's own limit for non-ASCII names.
