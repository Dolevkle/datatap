---
"datatap": patch
"@datatap/postgres": patch
---

`pg` is now an optional peer dependency, so `npm install datatap` no longer installs the Postgres driver. Install `pg` next to `datatap` or `@datatap/postgres` when you load into Postgres.
