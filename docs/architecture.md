# datatap architecture

datatap is a TypeScript library that moves data from sources (APIs, databases, files) into the app developer's own database. It borrows dlt's proven concepts and ships them as an npm package for app developers.

## Goals

1. **Ten minutes to first data.** One install, a few lines of code, rows in your database.
2. **Correct incremental sync.** A run either commits its data and its sync state together, or commits neither.
3. **Automatic schemas.** Tables and columns are inferred from the data and evolve without breaking existing rows.
4. **Library, not platform.** It runs in your process and stores its state in your database. There is no service to deploy.
5. **Runs anywhere.** `@datatap/core` has no Node.js imports. Runtime-specific code lives in destination and source packages. Users install one package, `datatap`, and import `datatap`, `datatap/rest`, `datatap/sqlite` or `datatap/postgres`.
6. **Easy to extend.** Connectors are plain async generators, and destinations implement a small Promise interface. Neither needs Effect, so humans and AI agents can write them. datatap's own sources and destinations use Effect inside, but present the same Promise interfaces.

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
                   ├──► memory(), third-party destinations (Promises)
                   │
                   ▼
              fromEffect (@datatap/core/internal)
                   │
                   ▼
              @datatap/sqlite, @datatap/postgres (Effect, internal)
```

The rule: public interfaces stay Promise-based, and first-party internals may use Effect. Effect runs the engine, `datatap/rest` and the SQLite and Postgres destinations, and never appears in the signatures you call. Inside the engine, the destination is wrapped in a `DestinationClient` service (`Context.Service` plus a `Layer`) that owns the connection's lifetime, turns every destination call into a typed `DestinationError` with a tracing span, and runs each resource's work in a transaction that commits on success and rolls back on any failure or interruption. Errors are the exception: thrown errors are tagged classes with a `_tag` field, which callers can inspect without knowing Effect. `run` rejects with a `RunError` whose `cause` is an `ExtractError`, `DataError`, `DestinationError` or `StateError`.

## One run, step by step

1. **Connect** to the destination and read the pipeline's stored state (schema and cursors). The state is decoded with Effect `Schema`, because it comes from outside the process. A broken state fails the run here, before any resource starts.
2. For each resource, **in its own transaction**:
   1. **Extract.** Call the resource's generator with the stored cursor (`lastValue`) and an `AbortSignal`. It may yield single records or arrays (pages). The cursor passed here is a hint for the source, read at run start.
   2. **Claim the resource.** When the first batch arrives, or at the end if there is none, lock the resource's table for the rest of the transaction and read the state again. The table schema and the cursor used to filter come from this read, not from the run-start state, so a run that overlaps another run of the same resource sees what that run committed.
   3. **Filter incrementally.** Drop records older than the cursor, and records at exactly the cursor value that were already loaded. Then advance the cursor.
   4. **Normalize in batches.** Flatten nested objects into `parent__child` columns, store arrays as JSON, convert names to `snake_case` (Unicode letters and digits are kept, lowercased and NFC-normalized, so `имя` stays `имя` and `café` stays distinct from `cafè`), infer column types, and compute schema changes against the known schema.
   5. **Load.** Apply schema changes (create the table, add columns), then insert or upsert the batch.
   6. **Merge the state.** Take a short pipeline-wide lock, read the state once more, and replace only this resource's table schema and cursor in it.
   7. **Commit** the rows, the schema and the new cursor in the same transaction. Any failure rolls all of it back, so the next run retries from the old cursor.
3. Return a `LoadResult` with the load ID and, per resource, the status `loaded`, the table, row count and schema changes.

A failing resource stops the run. Resources that finished earlier stay committed. The run rejects with a `RunError` that lists every resource as `loaded`, `failed` or `skipped`, with the load ID, so the caller knows what landed. A failure before any resource starts, such as an unreadable state or a refused connection, lists every resource as `skipped`.

Every error has a `kind` (`auth`, `rate-limit`, `transient`, `data`, `cancelled` or `unknown`) and a `retryable` flag derived from it by one table in `failure.ts`: only `rate-limit`, `transient` and `cancelled` are retryable. `retryable` answers "can a later run succeed without a change?", not "retry now". A source or destination can classify its own failures without importing anything: when the thrown value has a `kind` and an optional string `hint`, the engine copies them onto the error, and anything else is `unknown`. `datatap/rest` does this. A destination can also classify its own failures: an optional `classify(error)` on `Destination` returns a kind and a hint, or `undefined` to fall back to the rule above, and the engine prefers it over the fields on the thrown value. It exists because `RunError.cause.cause` must stay the driver's own error, so the destination cannot wrap or tag the error it throws. The Postgres destination classifies by a lookup table over SQLSTATE codes, SQLSTATE classes and Node system error codes: a bad password or missing privilege is `auth`, a refused or dropped connection, a shutdown, a deadlock or a serialization failure is `transient`, and a rejected value (classes `22` and `23`) is `data`. The SQLite destination classifies by the primary result code of the `node:sqlite` error (`errcode & 0xff`): busy and locked are `transient`, read-only is `auth`, and constraint, datatype mismatch, too big and range are `data`. Anything a table does not list stays `unknown`. This keeps working when an app ends up with two copies of `@datatap/core`, where an `instanceof` check would fail. `datatap/rest` uses the same table to decide what to retry inside the run, so the two never disagree.

`run(target, options)` takes three options. `signal` cancels the run, which rolls back the resource in progress and rejects with a `RunError` whose cause is a `CancelledError`. The engine races each step against the signal rather than letting the runtime interrupt the whole run, so the outcome list survives cancellation. `fullRefresh: true` ignores stored incremental values and empties each table before loading it, while keeping the schema. `onProgress` receives `resource-started`, `batch-loaded`, `resource-finished` and `resource-failed` events. `batch-loaded` carries `estimatedTotal` once the resource has called `setEstimatedTotal` from its `load` context, which `datatap/rest` does when an `offset` paginator has a `totalPath`. Inside the engine it is a `Progress` service, and an exception thrown by the callback is logged instead of failing the run.

## Key design decisions

### Incremental sync without duplicates or gaps

A resource declares `incremental: { field: "updated_at", start }`. State stores the highest value of that field seen so far (internally, the _cursor_) plus the keys of the records at exactly that value (the _boundary_). On the next run, a record is dropped if its cursor is lower than the stored value, or equal to it and already in the boundary. This handles APIs that return the boundary record again (`since=` is often inclusive) without losing records that share a timestamp. Boundary keys are the primary key when there is one, and otherwise a stable hash of the record.

Cursor values are compared by meaning, not by text, so the stored state keeps the raw value. ISO 8601 timestamps compare by instant at microsecond precision, so offsets across a DST change and trimmed zero fractions order correctly. For the cursor, a timestamp is a date-time with a zone (`2026-01-01T00:00:00Z`, `…+02:00`), a date-time without one (`2026-01-01T00:00:00`, or with a space instead of `T`), or a date (`2026-01-01`). A missing zone is read as UTC and a date as midnight UTC, so a `start` of `"2026-01-01"` keeps every later zoned record. A date or time that does not exist on the calendar, such as `2026-02-30`, `2026-13-01` or hour `24:00`, is not a timestamp. Schema inference is stricter and still types only zoned strings as `timestamp`. Two strings that both spell the same instant are equal, and the boundary keys decide. Two canonical decimal strings such as `"9"` and `"10"` compare as exact numbers, including integers beyond `Number.MAX_SAFE_INTEGER`. Numbers compare numerically, and any other pair of strings compares as text. When string kinds mix, the kind decides first: every other string sorts before every canonical decimal, which sorts before every timestamp. That keeps the order total, so the stored cursor does not depend on the order records arrive in. Other strings sort lowest so that a placeholder such as `""` or MySQL's `0000-00-00 00:00:00` never becomes the stored cursor over real values. A record with such a value is loaded when it is first seen, and it never hides later records.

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
- Two fields of one record that normalize to the same column (`fooBar` and `foo_bar`, or a field named `_datatap_load_id`) fail the run with a `DataError` naming both fields and the column, instead of one silently overwriting the other.
- A `merge` table keeps the primary key it was created with. If `primaryKey` changes to a different set of columns, the run fails with a `DataError`; drop the table to change the key.

### State lives in your database

Each destination keeps a `_datatap_state` table with one row per pipeline. The row holds the schema and cursors as JSON. Writing that row is part of each resource's transaction. Table schemas and cursors are both keyed by the resource's table name, which is unique in a destination, so two sources can each have a resource called `issues`. State written before this keying, under the resource name, is not read.

Runs of one pipeline can overlap, for example a cron job that starts before the last one ends. Each resource transaction rewrites the whole state row, so the engine merges instead of overwriting: it locks the resource, re-reads the state when it starts writing rows, and before writing the row it takes a pipeline-wide lock, re-reads the row and changes only its own resource's entries. How runs wait for each other depends on the destination. On Postgres, the resource lock is taken at the first batch, not at `BEGIN`, so a run whose source is still waiting does not block another run of the same resource, and runs of different resources never wait on each other except for the short state lock at the end. On SQLite, a resource transaction opens lazily: `begin` runs no SQL, and the first operation, which is always `lockResource`, runs `BEGIN IMMEDIATE`. That takes the single write lock of the whole database file, so it is taken at the first batch, like the Postgres resource lock, and a run whose source is still waiting for data holds nothing. Once a run holds the lock, a second run on the same file waits for it, whatever resource it loads. A `SQLITE_BUSY` from `BEGIN IMMEDIATE`, from `COMMIT` (the transaction stays open, which SQLite allows to retry) and from the `CREATE TABLE IF NOT EXISTS` at connect is retried on an Effect `Schedule` on the `Clock`, with exponential delays from 5 ms capped at 100 ms and the last attempt exactly at `busyTimeoutMs` (default 5000, set in `sqlite({ path, busyTimeoutMs })`). After that the run fails with the driver's error, which is `transient` with a hint that names `busyTimeoutMs`. `0` fails at once. The retry is not `PRAGMA busy_timeout`: `DatabaseSync` is synchronous, so SQLite's own wait would block the event loop of the whole app for the length of the wait, while a sleeping fiber does not. The transaction is one state (`idle`, `open` or `closed`) set in the same synchronous step as the SQL that changes it, so an interrupted wait leaves it `idle` with nothing open, and `commit` or `rollback` on an `idle` transaction do nothing. A busy `readState` outside a transaction is not retried.

### Public interfaces are Promises, first-party internals may use Effect

App developers and connector authors see only Promises, async iterables and tagged error classes, so writing a source or destination needs no Effect. datatap's own packages use Effect where it pays: typed errors, scopes for connections, and interruption for cancellation.

A first-party destination is an Effect `EffectConnection` built under a `Scope`. `fromEffect` in `@datatap/core/internal` turns it into the public `Destination`. `connect()` opens the scope and `close()` closes it, so connections and owned pools are `acquireRelease` resources. Each method runs its Effect as a Promise. The lock methods race it against the `AbortSignal` the engine passes, so a fired signal interrupts the lock wait and rejects with `Cancelled while waiting for a lock.` A failure rejects with the driver's own error, not a wrapper, so `RunError.cause.cause` is still the `pg` or `node:sqlite` error. The optional third argument of `fromEffect` is the destination's `classify` function, which becomes `Destination.classify`. The engine adapts every destination, first-party or not, through the same Promise interface, so classifying errors and running transactions has one owner. `memory()` stays plain Promise code because it is synchronous and serves as the in-repo example of the public interface. `@datatap/core/internal` is published for datatap's own packages only and carries no semver promise.

We considered letting the engine call first-party destinations through Effect directly. That needs a second adapter and a registry from `Destination` objects to their Effect implementations, plus a second path through the engine. One adapter in the other direction keeps one path.

### Destinations are small and dumb

The engine computes everything: schema diffs, normalized rows, when to truncate, and how to merge the state row. A destination only has to execute those operations inside a transaction, and provide two locks that last until the transaction ends: `lockResource({ pipeline, resource }, signal)` and `lockState(pipeline, signal)`. Postgres uses `pg_advisory_xact_lock` on a hash of the schema, pipeline and resource. A lock can wait for another run to commit, so the engine passes an `AbortSignal` that fires when the wait is interrupted, for example when the run is cancelled. A destination whose lock can block must stop waiting when it fires, including when the signal has already fired before the wait starts. Postgres destroys the waiting connection when the lock wait is interrupted (`release(true)` on the pool client): the pending lock query rejects, and the run fails as cancelled at once instead of after the other run commits. A backend blocked on a lock does not notice a closed socket by itself, so right before each lock wait the transaction runs `SET LOCAL client_connection_check_interval = '1s'`. Within about a second of the socket closing, Postgres ends that backend, which rolls back its transaction and releases only its own locks, while the other run still holds its lock. The setting exists from Postgres 14, so the destination reads `server_version_num` once at connect and skips it on older servers, where a cancelled wait's backend lingers until the holder commits. This needs no second connection, so it works when the database refuses new ones, and it cannot touch another query on the caller's pool. The destroyed connection is never returned to the pool, and the later rollback and close skip it. SQLite takes its lock in the first `lockResource` with `BEGIN IMMEDIATE`, because the file already allows one writer at a time, and waits for it by retrying on the `Clock`, so the same interruption stops its wait. A destination can add `classify(error)` to give its failures a `kind` and a `hint`. The memory destination allows one open transaction. That keeps new destinations easy to write, and keeps the logic that has to be correct in one well-tested place.

### The REST source describes an API instead of coding it

`@datatap/rest` turns a description of an API into a source. A resource names an endpoint. The client handles everything around it:

- **Pagination.** `auto` (the default) follows a `Link: rel="next"` header, then a next-page URL at `next`, `links.next` or `next_page_url`. You can also pick `link-header`, `next-url`, `cursor`, `offset`, `page-number` or `single-page`. Each paginator is a pure function from the current URL and response to the next URL. A paginator that asks for a page it already fetched fails instead of looping forever.
- **Records.** They come from `dataPath` when it is set. Otherwise they come from the top-level array, or the first array property of the response, or the response object itself.
- **Auth.** Supports `bearer`, `basic`, and `api-key` in a header or the query. The headers of every request, whether a first page, a next page or a redirect hop, are computed from the configuration and that request's URL. On the client's own origin, the request carries all configured `headers` and the `auth` credentials. On any other origin, it carries no `auth` credentials and none of the configured `authorization`, `cookie` or `proxy-authorization` headers, nor a header named like the `api-key`. An `api-key` in the query is removed from its URL, every copy of the parameter, when a redirect `Location` or a next link copies the query string to another origin. So a next-page link or a redirect to a CDN never receives the token, and a chain that returns to the client's own origin sends them again. Only those standard credential headers and the `auth` option are scoped to the origin: put a custom secret header in `auth` as an `api-key` so it is scoped too. The client follows redirects itself (301, 302, 303, 307 and 308, at most 20 hops, each relative `Location` resolved against the current URL). More than 20 redirects, or a redirect without a usable `Location`, fails as a `data` error. Error messages use the URL without credentials.
- **Retries.** Network errors, 408, 429 and 5xx are retried with exponential backoff and jitter (Effect `Schedule`). A `Retry-After` header replaces the computed delay. Every delay is capped at `maxDelayMs`. Other 4xx responses fail at once and quote the start of the response body. Each REST error carries a `kind`: 401 and 403 are `auth` with a hint about credentials, 429 is `rate-limit`, network errors, 408 and 5xx are `transient`, and other 4xx, malformed JSON and broken pagination are `data`.
- **Rate limits.** `requestsPerSecond` spaces out requests from one client.
- **Incremental.** `incremental: { field, param, start }` sends the last loaded value of `field` as the `param` query parameter. The engine still filters records at the boundary, so inclusive `since=` filters are safe.

Inside the package, `RestClient` is a `Context.Service` that owns `fetch`, auth, throttling and retries. The record stream is `Stream.paginate` over URLs, exposed to the engine as a plain async iterable. Responses are parsed and validated with `Schema.fromJsonString(Schema.Json)`, so the code only ever handles typed JSON.

## Packages

| Package             | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `datatap`           | The package users install. Re-exports `@datatap/core`, with `datatap/rest`, `datatap/sqlite` and `datatap/postgres` as subpaths. All packages are versioned together (Changesets `fixed` group).                                                                                                                                                                                                                                                                                               |
| `@datatap/core`     | Public API, the Effect engine, the destination interface, and `memory()`, an in-memory destination for tests. The `@datatap/core/internal` subpath holds `fromEffect` for datatap's own destinations.                                                                                                                                                                                                                                                                                          |
| `@datatap/sqlite`   | SQLite destination built on `node:sqlite` (Node 22.18+), with no native dependencies. Types map to `INTEGER`, `REAL` and `TEXT`. Timestamps are stored as UTC text with six fraction digits (`2026-01-02T01:04:05.000000Z`), so text order is time order. Merge tables declare their key columns `NOT NULL`, because SQLite otherwise allows NULL in a non-integer primary key. Writes read results as bigints, so integer keys above 2^53 do not overflow.                                    |
| `@datatap/rest`     | Declarative REST source: pagination, auth, retries, rate limiting and incremental parameters. Uses only `fetch`.                                                                                                                                                                                                                                                                                                                                                                               |
| `@datatap/postgres` | Postgres destination on `pg` for Supabase, Neon, RDS or self-hosted Postgres. It creates its schema and state table under an advisory lock, so first runs that start together do not collide. Native types (`bigint`, `double precision`, `boolean`, `timestamptz`, `jsonb`), a configurable schema, schema changes inside the load transaction, chunked multi-row inserts, and names over 63 UTF-8 bytes shortened with a stable hash. Tested against a real Postgres through Testcontainers. |

## Roadmap

| Milestone | Scope                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1** ✓  | Core engine, `memory()` and SQLite destinations, incremental sync, schema evolution, all three write dispositions.                                |
| **M2** ✓  | Declarative REST source: pagination styles, auth, rate limits and retries with backoff, incremental parameters.                                   |
| M2.5      | Dependent resources (for example comments per issue, using the parent's fields in the path), POST endpoints, OAuth2 client credentials.           |
| **M3** ◐  | Postgres destination ✓ and timestamp detection ✓. Still to do: typed schema output (TypeScript types and Drizzle tables) and DuckDB.              |
| M4        | `npx datatap add <source>`, AI-generated connectors checked against recorded API responses, a first set of 10 sources.                            |
| M5        | Checkpoints that resume a run inside serverless time limits, resources extracted in parallel, nested arrays as child tables, vector destinations. |
