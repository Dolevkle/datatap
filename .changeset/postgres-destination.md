---
"@datatap/postgres": minor
"@datatap/core": minor
---

Add `@datatap/postgres`, a Postgres destination for Supabase, Neon, RDS or self-hosted Postgres. Columns get native types (`bigint`, `double precision`, `boolean`, `timestamptz`, `jsonb`), tables go in a configurable schema, schema changes run inside the load transaction, inserts are chunked under Postgres's parameter limit, and names longer than 63 characters are shortened with a stable hash. Schema inference in core now detects ISO 8601 date-time strings with a time zone as `timestamp` columns. They still fit existing `text` columns, so existing tables are unaffected.
