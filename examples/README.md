# Examples

Runnable programs that load real data into a SQLite file (or Postgres). They import `@datatap/*` exactly as an app would, and `vp check` type-checks and lints them, so they always match the current API.

Run one from the repository root. The optional last argument is the database file to write (each example has a default, and `*.db` files are git-ignored):

```sh
vpx examples/github-issues.ts                       # or: pnpm exec vpx examples/github-issues.ts
vpx examples/github-issues.ts facebook/react react.db
```

| Example                                    | Source                                 | What it shows                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`github-issues.ts`](github-issues.ts)     | GitHub REST API                        | `Link` header pagination, `merge` by `id`, incremental `since=` loading (the second run loads 0 rows), and `map` with `readPath` to keep 11 useful fields instead of about 150 flattened ones. Set `GITHUB_TOKEN` to raise GitHub's limit of 60 requests per hour.                      |
| [`github-postgres.ts`](github-postgres.ts) | GitHub REST API to Postgres            | The same GitHub sync into Postgres (`DATABASE_URL`, for example from Supabase or Neon) in a `github` schema. Dates become `timestamptz`, labels become `jsonb`, and the sync state is queryable `jsonb` in `github._datatap_state`.                                                     |
| [`typed-tables.ts`](typed-tables.ts)       | GitHub REST API to SQLite and Postgres | `pipeline.schema()`, `rowTypes` and `drizzleSchema`: loads issues into SQLite (and into Postgres when `DATABASE_URL` is set) and writes the generated files to [`generated/`](generated/). Rerunning it regenerates the files from the committed state, even when the run loads 0 rows. |
| [`typed-queries.ts`](typed-queries.ts)     | The generated tables                   | Imports the committed Drizzle tables and queries the loaded issues with `drizzle-orm`: SQLite through `sqlite-proxy` over `node:sqlite`, Postgres through `node-postgres`, and a raw `pg` query typed with the generated row type. Run `typed-tables.ts` first.                         |
| [`pokemon.ts`](pokemon.ts)                 | PokéAPI                                | The `auto` paginator following the `next` URL in the body, and records found automatically under `results`. Loads about 1,350 rows.                                                                                                                                                     |
| [`products.ts`](products.ts)               | DummyJSON                              | Offset pagination with `skip`, `limit` and `total`, `replace` writes, nested objects flattened into columns such as `dimensions__width`, and arrays stored as JSON.                                                                                                                     |
| [`csv-orders.ts`](csv-orders.ts)           | A local CSV file                       | A custom resource written as a plain async generator, with no REST package. The engine does the incremental filtering on `created_at`, so the second run loads 0 rows even though the whole file is read again.                                                                         |

## Writing your own

Start from the example closest to your source:

- **A REST API:** copy `github-issues.ts` and change `baseUrl`, the paginator and the resources. See the `Paginator` type in `datatap/rest` for the supported styles.
- **Anything else** (a file, a queue, a database, an SDK): copy `csv-orders.ts`. Yield records or arrays of records from `load`, and datatap handles the table, the schema and the cursor.

When you use `map`, keep the `primaryKey` and incremental `cursor` fields in the records it returns.
