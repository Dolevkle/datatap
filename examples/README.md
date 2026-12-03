# Examples

Runnable programs that load real data into a SQLite file. They import `@datatap/*` exactly as an app would, and `vp check` type-checks and lints them, so they always match the current API.

Run one from the repository root. The optional last argument is the database file to write (each example has a default, and `*.db` files are git-ignored):

```sh
vpx examples/github-issues.ts                       # or: pnpm exec vpx examples/github-issues.ts
vpx examples/github-issues.ts facebook/react react.db
```

| Example                                    | Source                      | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`github-issues.ts`](github-issues.ts)     | GitHub REST API             | `Link` header pagination, `merge` by `id`, and incremental `since=` loading, so the second run loads 0 rows. A child resource loads the comments of each issue and tags them with `_issues_number`. A Zod `schema` keeps 12 useful fields instead of about 150 flattened ones, and TypeScript checks `primaryKey`, `cursor.field` and `{number}` against its output. Set `GITHUB_TOKEN` to raise GitHub's limit of 60 requests per hour. |
| [`github-postgres.ts`](github-postgres.ts) | GitHub REST API to Postgres | The same GitHub sync into Postgres (`DATABASE_URL`, for example from Supabase or Neon) in a `github` schema, without a schema. Every field is stored, nested objects become columns such as `user__login`, and `filter` drops pull requests. Dates become `timestamptz`, labels become `jsonb`, and the sync state is queryable `jsonb` in `github._datatap_state`.                                                                      |
| [`pokemon.ts`](pokemon.ts)                 | PokéAPI                     | The `auto` paginator following the `next` URL in the body, and records found automatically under `results`. Loads about 1,350 rows.                                                                                                                                                                                                                                                                                                      |
| [`products.ts`](products.ts)               | DummyJSON                   | Offset pagination with `skip`, `limit` and `total`, `replace` writes, nested objects flattened into columns such as `dimensions__width`, and arrays stored as JSON.                                                                                                                                                                                                                                                                      |
| [`csv-orders.ts`](csv-orders.ts)           | A local CSV file            | A custom `resource()` written as a plain async generator, with no REST package. The engine does the incremental filtering on `created_at`, so the second run loads 0 rows even though the whole file is read again.                                                                                                                                                                                                                      |
| [`orders-parquet.ts`](orders-parquet.ts)   | A local CSV file to Parquet | The filesystem destination: Parquet files in `lake/orders/` and the table's state object in `lake/_datatap/`, ready for DuckDB. Set `S3_BUCKET` to write to S3 instead, with credentials from the AWS SDK's default chain.                                                                                                                                                                                                               |

## Writing your own

Start from the example closest to your source:

- **A REST API:** copy `github-issues.ts` and change `baseUrl`, `paginate` and the resources. See the `Paginate` type in `datatap/rest` for the supported styles. Any [Standard Schema](https://standardschema.dev) library works as a `schema`, such as Zod, Valibot or ArkType. Without one, records are typed as JSON objects.
- **Anything else** (a file, a queue, a database, an SDK): copy `csv-orders.ts`. Yield records or arrays of records from `load`, and datatap handles the table, the schema and the cursor.

TypeScript checks `primaryKey`, `cursor.field`, `include` and path `{placeholders}` against the record type, which comes from the `schema` output or from what `load` yields.
