---
"datatap": minor
"@datatap/core": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
"@datatap/codegen": minor
---

Generate TypeScript types for the tables datatap creates.

- `pipeline.schema()` describes every table that committed runs created, with the exact names and column types the destination used. It rejects for a destination that does not implement the new optional `describe` method. `DatabaseSchema`, `DatabaseTable`, `DatabaseColumn`, `Dialect` and `DriverType` are exported.
- `datatap/sqlite` and `datatap/postgres` implement `describe`. Postgres reports the shortened physical names.
- New `@datatap/codegen` package, available as `datatap/codegen`: `rowTypes(schema)` writes plain row interfaces typed as the database driver returns values, and `drizzleSchema(schema)` writes Drizzle tables and row types for SQLite and Postgres.
