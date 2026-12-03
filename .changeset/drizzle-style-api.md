---
"datatap": minor
"@datatap/core": minor
"@datatap/rest": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
---

Move to a Drizzle-style API with typed resources and state per table.

- **Breaking:** `createPipeline({ name, destination, batchSize })` is now `datatap({ destination, batchSize })`. The client has no name, and `run` takes one resource or an array of them.
- **Breaking:** `defineResource({ name, ... })` is now `resource(name, { ... })`, `incremental` is now `cursor`, and `tableName` is now `table`. `defineSource` and the `Source` type are removed. Pass an array of resources to `run` instead.
- `resource()` checks `primaryKey` and `cursor.field` against the records that `load` yields, so a misspelled field does not compile. `write: "merge"` without a `primaryKey` does not compile either, and throws a `TypeError` when it runs.
- **Breaking:** `restApi({ name, client, resources })` is now `rest(options).resource(name, options)`. The client options move into `rest()`. The endpoint options (`path`, `params`, `headers`, `dataPath`) move into the resource. `paginator: { type: "link-header" }` is now `paginate: "link-header"`.
- **Breaking:** a dependent resource passes the parent resource itself, as in `parent: issues, include: ["id"], path: "issues/{number}/comments"`. TypeScript checks the placeholders and `include` against the parent's record type, so an unknown parent or a cycle cannot be written.
- **Breaking:** `map` is replaced by `schema`, which takes any Standard Schema (Zod, Valibot, ArkType, Effect Schema), and `filter`. The schema's output is the stored row, and placeholders read the parent record as its schema returned it.
- `rest({ concurrency })` fetches the children of that many parents at once and stores them in parent order. With 20 ms of latency per request, 64 cut a run of 500 parents from 11.9 s to 0.45 s.
- `bearer(token)`, `basic(username, password)` and `apiKey(name, value, location)` build `auth`. `bearer` sends no header for an empty or missing token.
- **Breaking:** state is one `_datatap_state` row per table, keyed by `table_name`, instead of one row per pipeline. Runs that load different tables never touch each other's cursor, and on Postgres they never wait for each other. State from earlier builds is not read. Drop `_datatap_state` before the first run.
- **Breaking:** `StateError` has `table` instead of `pipeline`, and `RunError` and `CancelledError` no longer have `pipeline`. For destination authors, `DestinationTransaction.lockResource` and `lockState` are replaced by `claim(table, signal)`, which locks the table until the transaction ends and returns its stored state. `DestinationConnection.readState(table, signal)` takes the table.
