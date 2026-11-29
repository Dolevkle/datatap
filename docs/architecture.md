# datatap architecture

datatap is a TypeScript library that moves data from sources (APIs, databases, files) into the app developer's own database. It borrows dlt's proven concepts and ships them as an npm package for app developers.

## Goals

1. **Ten minutes to first data.** One install, a few lines of code, rows in your database.
2. **Correct incremental sync.** A run either commits its data and its sync state together, or commits neither.
3. **Automatic schemas.** Tables and columns are inferred from the data and evolve without breaking existing rows.
4. **Library, not platform.** It runs in your process and stores its state in your database. There is no service to deploy.
5. **Runs anywhere.** `@datatap/core` has no Node.js imports. Runtime-specific code lives in destination and source packages. Users install one package, `datatap`, and import `datatap`, `datatap/rest`, `datatap/sqlite`, `datatap/postgres` or `datatap/codegen`.
6. **Easy to extend.** Connectors are plain async generators, and destinations implement a small Promise interface. Neither needs Effect, so humans and AI agents can write them.

Non-goals for now: data-warehouse destinations, transformations (dbt-style), a hosted UI, and OAuth flows for end users.

## Concepts

| Concept         | What it is                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| **Resource**    | A named stream of records, defined by an async generator. Becomes one table.                                |
| **Source**      | A named group of resources, for example the `github` source with `issues` and `pulls` resources.            |
| **Pipeline**    | A named, stateful binding of sources to a destination. Its name keys the sync state.                        |
| **Destination** | Where data lands (SQLite, Postgres, in-memory). Applies schema changes and writes rows inside transactions. |
| **Schema**      | Tables and columns inferred from records, stored with the pipeline state.                                   |
| **State**       | Per-resource sync state (the incremental cursor), stored in the destination next to the data.               |
| **Load**        | One `pipeline.run()`. Every row records the `_datatap_load_id` that wrote it.                               |

## Layers

```
 Your app ──► Public API (Promises)           defineResource, defineSource, createPipeline
                   │
                   ▼
              Engine (Effect, internal)        extract ─► incremental filter ─► normalize ─► load
                   │                           typed errors, scopes, interruption, streaming
                   ▼
              Destination interface (Promises) begin / applySchemaChanges / insert / upsert / commit
                   │
                   ▼
              @datatap/sqlite, @datatap/postgres, memory()
```

Effect runs the engine internally and never appears in the signatures you call. Inside the engine, the destination is wrapped in a `DestinationClient` service (`Context.Service` plus a `Layer`) that owns the connection's lifetime, turns every destination call into a typed `DestinationError` with a tracing span, and runs each resource's work in a transaction that commits on success and rolls back on any failure or interruption. Errors are the exception: thrown errors are tagged classes with a `_tag` field, which callers can inspect without knowing Effect. `run` rejects with a `RunError` whose `cause` is an `ExtractError`, `DataError`, `DestinationError` or `StateError`.

## One run, step by step

1. **Connect** to the destination and read the pipeline's stored state (schema and cursors). The state is decoded with Effect `Schema`, because it comes from outside the process.
2. For each resource, **in its own transaction**:
   1. **Extract.** Call the resource's generator with the stored cursor (`lastValue`) and an `AbortSignal`. It may yield single records or arrays (pages).
   2. **Filter incrementally.** Drop records older than the cursor, and records at exactly the cursor value that were already loaded. Then advance the cursor.
   3. **Normalize in batches.** Flatten nested objects into `parent__child` columns, store arrays as JSON, convert names to `snake_case`, infer column types, and compute schema changes against the known schema.
   4. **Load.** Apply schema changes (create the table, add columns), then insert or upsert the batch.
   5. **Commit** the rows, the schema and the new cursor in the same transaction. Any failure rolls all of it back, so the next run retries from the old cursor.
3. Return a `LoadResult` with the load ID and, per resource, the status `loaded`, the table, row count and schema changes.

A failing resource stops the run. Resources that finished earlier stay committed. The run rejects with a `RunError` that lists every resource as `loaded`, `failed` or `skipped`, with the load ID, so the caller knows what landed. A failure before any resource starts, such as an unreadable state or a refused connection, lists every resource as `skipped`.

Every error has a `kind` (`auth`, `rate-limit`, `transient`, `data`, `cancelled` or `unknown`) and a `retryable` flag derived from it by one table in `failure.ts`: only `rate-limit`, `transient` and `cancelled` are retryable. `retryable` answers "can a later run succeed without a change?", not "retry now". A source or destination can classify its own failures without importing anything: when the thrown value has a `kind` and an optional string `hint`, the engine copies them onto the error, and anything else is `unknown`. `datatap/rest` does this. The SQLite and Postgres destinations do not yet, so their failures, including a refused connection, are `unknown`. This keeps working when an app ends up with two copies of `@datatap/core`, where an `instanceof` check would fail. `datatap/rest` uses the same table to decide what to retry inside the run, so the two never disagree.

`run(target, options)` takes three options. `signal` cancels the run, which rolls back the resource in progress and rejects with a `RunError` whose cause is a `CancelledError`. The engine races each step against the signal rather than letting the runtime interrupt the whole run, so the outcome list survives cancellation. `fullRefresh: true` ignores stored incremental values and empties each table before loading it, while keeping the schema. `onProgress` receives `resource-started`, `batch-loaded`, `resource-finished` and `resource-failed` events. `batch-loaded` carries `estimatedTotal` once the resource has called `setEstimatedTotal` from its `load` context, which `datatap/rest` does when an `offset` paginator has a `totalPath`. Inside the engine it is a `Progress` service, and an exception thrown by the callback is logged instead of failing the run.

## Key design decisions

### Incremental sync without duplicates or gaps

A resource declares `incremental: { field: "updated_at", start }`. State stores the highest value of that field seen so far (internally, the _cursor_) plus the keys of the records at exactly that value (the _boundary_). On the next run, a record is dropped if its cursor is lower than the stored value, or equal to it and already in the boundary. This handles APIs that return the boundary record again (`since=` is often inclusive) without losing records that share a timestamp. Boundary keys are the primary key when there is one, and otherwise a stable hash of the record.

### Write modes

A resource's `write` option. (The stored table schema calls it `writeDisposition`, dlt's name, which destinations read.)

| `write`            | Behavior                                                                    |
| ------------------ | --------------------------------------------------------------------------- |
| `append` (default) | Insert every record.                                                        |
| `replace`          | Empty the table, then insert, all in one transaction.                       |
| `merge`            | Upsert by `primaryKey`. The type system requires a primary key for `merge`. |

### Schema inference and evolution

- Column types: `text`, `bigint`, `double`, `bool`, `timestamp`, and `json` (from arrays). A value is a `timestamp` when it is a `Date`, or a string in ISO 8601 date-time form with a time zone (`2026-01-02T03:04:05Z`, `…+02:00`). Date-only strings and times without a zone stay `text`, because their meaning is ambiguous. A timestamp string still fits an existing `text` column, so turning detection on never breaks existing tables.
- A field that is `null` or missing everywhere so far creates no column until a typed value shows up.
- New fields become `add-columns` changes. Columns are never dropped or narrowed.
- An integer value fits a `double` column. Any other type mismatch goes into a _variant column_, `<column>__v_<type>`, so no data is lost and no existing column changes type. This is dlt's rule.
- Primary key columns cannot get variants. A mismatched or missing primary key value fails the run with a `DataError`.

### State lives in your database

Each destination keeps a `_datatap_state` table with one row per pipeline. The row holds the schema and cursors as JSON. Writing that row is part of each resource's transaction. Connecting and reading state run no DDL: a missing state table reads as no state, and the schema and state table are created when the first transaction begins. That keeps `pipeline.schema()` read-only, so it works with a read-only role.

### Destinations are small and dumb

The engine computes everything: schema diffs, normalized rows, and when to truncate. A destination only has to execute those operations inside a transaction. That keeps new destinations easy to write, and keeps the logic that has to be correct in one well-tested place.

### Destinations describe their schema, generators render it

Apps want types for the tables datatap creates, and not every app uses an ORM. So the work splits on two axes instead of one generator per destination and client pair. A destination knows its physical schema: the dialect, the Postgres schema, the shortened names, and the SQL type of each column. The optional `describe(tables)` method on `Destination` turns the stored `TableSchema` list into a `DatabaseSchema` (`dialect`, `namespace`, tables of columns with `sqlType`, `driverType` and `primaryKey`). SQLite and Postgres build it from the same per-`ColumnType` table in `sql.ts` that `CREATE TABLE` reads, so the generated types cannot drift from the real DDL. `driverType` is what the driver returns by default (`pg` returns `bigint` as a string and `timestamptz` as a `Date`, `node:sqlite` returns every integer and boolean as a number).

`pipeline.schema()` connects, reads and decodes the committed state with the engine's own state path, closes, and returns `destination.describe(tables)` with the tables sorted by name. With no state yet it describes no tables. A destination without `describe` rejects with a `DestinationError`.

`@datatap/codegen` renders a `DatabaseSchema` into source text. It is plain synchronous TypeScript with no Effect and no runtime dependencies, because it only formats strings. `rowTypes` writes one interface per table typed by `driverType`. `drizzleSchema` writes one Drizzle table per table, looked up in a table keyed by dialect and then column type, so a new `ColumnType` or dialect is a compile error until it is mapped. Generated names are deterministic and collision-free: tables are sorted by name before names are assigned, and a table, row type, schema variable or imported builder never shares a name with another. The output puts each column on its own line, has no comments, and leaves line wrapping to your formatter. Adding Kysely or Prisma output means one more renderer, and adding a destination means one more `describe`.

### The REST source describes an API instead of coding it

`@datatap/rest` turns a description of an API into a source. A resource names an endpoint. The client handles everything around it:

- **Pagination.** `auto` (the default) follows a `Link: rel="next"` header, then a next-page URL at `next`, `links.next` or `next_page_url`. You can also pick `link-header`, `next-url`, `cursor`, `offset`, `page-number` or `single-page`. Each paginator is a pure function from the current URL and response to the next URL. A paginator that asks for a page it already fetched fails instead of looping forever.
- **Records.** They come from `dataPath` when it is set. Otherwise they come from the top-level array, or the first array property of the response, or the response object itself.
- **Auth.** Supports `bearer`, `basic`, and `api-key` in a header or the query. Credentials are only sent to the client's own origin, so a next-page link to a CDN never receives the token. Error messages use the URL without credentials.
- **Retries.** Network errors, 408, 429 and 5xx are retried with exponential backoff and jitter (Effect `Schedule`). A `Retry-After` header replaces the computed delay. Every delay is capped at `maxDelayMs`. Other 4xx responses fail at once and quote the start of the response body. Each REST error carries a `kind`: 401 and 403 are `auth` with a hint about credentials, 429 is `rate-limit`, network errors, 408 and 5xx are `transient`, and other 4xx, malformed JSON and broken pagination are `data`.
- **Rate limits.** `requestsPerSecond` spaces out requests from one client.
- **Incremental.** `incremental: { field, param, start }` sends the last loaded value of `field` as the `param` query parameter. The engine still filters records at the boundary, so inclusive `since=` filters are safe.

Inside the package, `RestClient` is a `Context.Service` that owns `fetch`, auth, throttling and retries. The record stream is `Stream.paginate` over URLs, exposed to the engine as a plain async iterable. Responses are parsed and validated with `Schema.fromJsonString(Schema.Json)`, so the code only ever handles typed JSON.

## Packages

| Package             | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `datatap`           | The package users install. Re-exports `@datatap/core`, with `datatap/rest`, `datatap/sqlite` and `datatap/postgres` as subpaths. All packages are versioned together (Changesets `fixed` group).                                                                                                                                                                                                                                                            |
| `@datatap/core`     | Public API, the Effect engine, the destination interface, and `memory()`, an in-memory destination for tests.                                                                                                                                                                                                                                                                                                                                               |
| `@datatap/sqlite`   | SQLite destination built on `node:sqlite` (Node 22.18+), with no native dependencies. Types map to `INTEGER`, `REAL` and `TEXT`. Timestamps are stored as UTC text with six fraction digits (`2026-01-02T01:04:05.000000Z`), so text order is time order. Merge tables declare their key columns `NOT NULL`, because SQLite otherwise allows NULL in a non-integer primary key. Writes read results as bigints, so integer keys above 2^53 do not overflow. |
| `@datatap/rest`     | Declarative REST source: pagination, auth, retries, rate limiting and incremental parameters. Uses only `fetch`.                                                                                                                                                                                                                                                                                                                                            |
| `@datatap/postgres` | Postgres destination on `pg` for Supabase, Neon, RDS or self-hosted Postgres. Native types (`bigint`, `double precision`, `boolean`, `timestamptz`, `jsonb`), a configurable schema, schema changes inside the load transaction, chunked multi-row inserts, and names over 63 characters shortened with a stable hash. Tested against a real Postgres through Testcontainers.                                                                               |


## Roadmap

| Milestone | Scope                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1** ✓  | Core engine, `memory()` and SQLite destinations, incremental sync, schema evolution, all three write dispositions.                                |
| **M2** ✓  | Declarative REST source: pagination styles, auth, rate limits and retries with backoff, incremental parameters.                                   |
| M2.5      | Dependent resources (for example comments per issue, using the parent's fields in the path), POST endpoints, OAuth2 client credentials.           |
| **M3** ◐  | Postgres destination ✓, timestamp detection ✓ and typed schema output ✓ (TypeScript row types and Drizzle tables). Still to do: DuckDB.           |
| M4        | `npx datatap add <source>`, AI-generated connectors checked against recorded API responses, a first set of 10 sources.                            |
| M5        | Checkpoints that resume a run inside serverless time limits, resources extracted in parallel, nested arrays as child tables, vector destinations. |
