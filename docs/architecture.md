# datatap architecture

datatap is a TypeScript library that pulls data from APIs, databases, and files into an application's own database.

## Goals

1. **Ten minutes to first data.** One install, a few lines of code, rows in your database.
2. **Correct incremental sync.** A run commits its data and sync state together, or commits neither.
3. **Automatic schemas.** Tables and columns are inferred from data and evolve without breaking existing rows.
4. **Library, not platform.** Runs in your process and stores state in your destination. No external service required.
5. **Runs anywhere.** `@datatap/core`, `@datatap/sql`, and `@datatap/rest` stay runtime-agnostic.
6. **Easy to extend.** Custom sources are plain async generators; third-party destinations implement a small Promise interface.

Non-goals for now: data-warehouse destinations, dbt-style transformations, hosted UI, end-user OAuth flows.

## Concepts

| Concept         | Role                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| **Resource**    | Named stream of records (`resource()` or `rest().resource()`). Maps to one table.                      |
| **Source**      | Factory for resources sharing a client (e.g., `rest({ baseUrl })`).                                    |
| **Client**      | Stateless `datatap({ destination })` binding.                                                          |
| **Destination** | Applies schema changes and writes rows transactionally (SQLite, Postgres, DuckDB, files/S3, memory).   |
| **State**       | Per-table row/object holding schema, cursor, and resumable `progress`, committed atomically with rows. |

## Layers

```
 Your app ──► Public API (Promises)           datatap, resource, rest().resource
                   │
                   ▼
              Engine (Effect, internal)        extract ─► incremental filter ─► normalize ─► load
                   │
                   ▼
              Destination interface (Promises) begin / claim / applySchemaChanges / insert / upsert / commit
                   │
                   ├──► memory(), third-party destinations (Promises)
                   ▼
              fromEffect (@datatap/core/internal)
                   ▼
              @datatap/sql ──► @datatap/sqlite, @datatap/postgres, @datatap/duckdb
```

## Roadmap

| Milestone     | Scope                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **M1–M2.6** ✓ | Core engine, SQLite, REST source (pagination, auth, OAuth2, POST, dependent resources), Drizzle-style API, per-table state. |
| **M3** ◐      | Postgres ✓, filesystem/S3 ✓, DuckDB ✓, timestamps ✓. Remaining: typed schema / Drizzle output.                              |
| **M4**        | `npx datatap add <source>`, starter connector set.                                                                          |
| **M5** ◐      | Resumable checkpoints ✓, parallel REST windows ✓. Remaining: parallel resources, nested child tables, vector destinations.  |
