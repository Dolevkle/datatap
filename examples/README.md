# Examples

Runnable programs that load real data into a SQLite file. They import `@datatap/*` exactly as an app would, and `vp check` type-checks and lints them, so they always match the current API.

Run one from the repository root. The optional last argument is the database file to write (each example has a default, and `*.db` files are git-ignored):

```sh
vpx examples/github-issues.ts                       # or: pnpm exec vpx examples/github-issues.ts
vpx examples/github-issues.ts facebook/react react.db
```

| Example                                    | Source                      | What it shows                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`github-issues.ts`](github-issues.ts)     | GitHub REST API             | `Link` header pagination, `merge` by `id`, incremental `since=` loading (the second run loads 0 rows), and `map` with `readPath` to keep 11 useful fields instead of about 150 flattened ones. Set `GITHUB_TOKEN` to raise GitHub's limit of 60 requests per hour.                                                                                                                                                     |
| [`github-postgres.ts`](github-postgres.ts) | GitHub REST API to Postgres | The same GitHub sync into Postgres (`DATABASE_URL`, for example from Supabase or Neon) in a `github` schema. Dates become `timestamptz`, labels become `jsonb`, and the sync state is queryable `jsonb` in `github._datatap_state`.                                                                                                                                                                                    |
| [`pokemon.ts`](pokemon.ts)                 | PokéAPI                     | The `auto` paginator following the `next` URL in the body, and records found automatically under `results`. Loads about 1,350 rows.                                                                                                                                                                                                                                                                                    |
| [`products.ts`](products.ts)               | DummyJSON                   | Offset pagination with `skip`, `limit` and `total`, `replace` writes, nested objects flattened into columns such as `dimensions__width`, and arrays stored as JSON.                                                                                                                                                                                                                                                    |
| [`csv-orders.ts`](csv-orders.ts)           | A local CSV file            | A custom resource written as a plain async generator, with no REST package. The engine does the incremental filtering on `created_at`, so the second run loads 0 rows even though the whole file is read again.                                                                                                                                                                                                        |
| [`verify-pipeline.ts`](verify-pipeline.ts) | A local fixture API         | The harness behind the `verify` agent skill (`.agents/skills/verify`): a local HTTP server that can hang or fail on a chosen page, a REST-to-SQLite or REST-to-Postgres run, a JSON snapshot of rows, cursors and state, and `check`, which asserts each journey's expected end state ([`verify-checks.ts`](verify-checks.ts)). Used to kill a run mid-resource or overlap two runs and prove every record lands once. |

## Writing your own

Start from the example closest to your source:

- **A REST API:** copy `github-issues.ts` and change `baseUrl`, the paginator and the resources. See the `Paginator` type in `datatap/rest` for the supported styles.
- **Anything else** (a file, a queue, a database, an SDK): copy `csv-orders.ts`. Yield records or arrays of records from `load`, and datatap handles the table, the schema and the cursor.

When you use `map`, keep the `primaryKey` and incremental `cursor` fields in the records it returns.
