---
"@datatap/postgres": patch
---

Runs that start at the same time on a schema that does not exist yet no longer fail with `duplicate key value violates unique constraint`. The Postgres destination now creates its schema and `_datatap_state` table under an advisory lock.
