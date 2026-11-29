<img src="assets/icon.svg" width="64" height="64" alt="">

# datatap

Tap into any data source from TypeScript. datatap pulls data from APIs, databases and files into your own database, with incremental sync, schema inference and typed tables.

> Early development. Nothing is published yet.

## Quick start

```sh
npm install datatap
```

```ts
import { createPipeline, defineResource } from "datatap";
import { sqlite } from "datatap/sqlite";

const issues = defineResource({
  name: "issues",
  write: "merge",
  primaryKey: "id",
  incremental: { field: "updated_at", start: "2026-01-01T00:00:00Z" },
  async *load({ lastValue, signal }) {
    const response = await fetch(`https://api.example.com/issues?since=${lastValue}`, { signal });

    yield await response.json();
  },
});

const pipeline = createPipeline({ name: "example", destination: sqlite({ path: "data.db" }) });
const result = await pipeline.run(issues);
```

Or describe a REST API and let `datatap/rest` handle pagination, auth, retries and the incremental parameter:

```ts
import { createPipeline } from "datatap";
import { restApi } from "datatap/rest";
import { postgres } from "datatap/postgres";

const github = restApi({
  name: "github",
  client: {
    baseUrl: "https://api.github.com/repos/dlt-hub/dlt",
    auth: { type: "bearer", token: process.env.GITHUB_TOKEN ?? "" },
    paginator: { type: "link-header" },
  },
  resources: [
    {
      name: "issues",
      write: "merge",
      primaryKey: "id",
      endpoint: { path: "issues", params: { state: "all", per_page: 100 } },
      incremental: { field: "updated_at", param: "since", start: "2026-01-01T00:00:00Z" },
    },
    "pulls",
  ],
});

const pipeline = createPipeline({
  name: "github",
  destination: postgres({ connectionString: process.env.DATABASE_URL ?? "" }),
});

await pipeline.run(github, {
  onProgress: (event) => console.log(event),
});
```

The first run creates an `issues` table with columns inferred from the data. Each later run fetches only records whose `updated_at` is newer than the last one loaded, upserts them by `id`, and adds columns for any new fields. Rows, schema and the incremental value are committed together, so a failed run changes nothing. Pass `{ fullRefresh: true }` to `run` to reload everything from `start`.

| Option on a resource            | Meaning                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------ |
| `write: "append"` (default)     | Insert every record.                                                           |
| `write: "replace"`              | Empty the table, then load.                                                    |
| `write: "merge"`                | Insert new records and update existing ones by `primaryKey`.                   |
| `incremental: { field, start }` | Load only records whose `field` grew since the last run, beginning at `start`. |

## Typed tables for your app

datatap infers your tables from the data, so it can also write the TypeScript for them: plain row types for any client (`pg`, `node:sqlite`, Kysely, raw SQL), or a [Drizzle](https://orm.drizzle.team) schema. Generate the files after a run and commit them next to your app code:

```ts
import { writeFile } from "node:fs/promises";
import { createPipeline } from "datatap";
import { drizzleSchema, rowTypes } from "datatap/codegen";
import { postgres } from "datatap/postgres";

const pipeline = createPipeline({
  name: "github",
  destination: postgres({ connectionString: process.env.DATABASE_URL ?? "", schema: "github" }),
});

await pipeline.run(github);

const schema = await pipeline.schema();

await writeFile("src/db/github-types.ts", rowTypes(schema));
await writeFile("src/db/github-drizzle.ts", drizzleSchema(schema));
```

`pipeline.schema()` describes every table that this pipeline's committed runs have created so far, with the exact names and column types the destination used, so it also works in a separate script. It only reads, so a read-only database role can call it, and calling it before the first run creates nothing. `rowTypes` writes one interface per table, typed as your database driver returns the values:

```ts
export interface IssuesRow {
  _datatap_load_id: string | null;
  id: string;
  title: string | null;
  is_pull_request: boolean | null;
  labels: unknown;
  updated_at: Date | null;
}
```

`drizzleSchema` writes a Drizzle table per resource and its row type. It needs `drizzle-orm` in your app. datatap itself does not depend on it:

```ts
import { bigint, boolean, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core";

const github = pgSchema("github");

export const issues = github.table("issues", {
  _datatap_load_id: text("_datatap_load_id"),
  id: bigint("id", { mode: "bigint" }).primaryKey(),
  title: text("title"),
  is_pull_request: boolean("is_pull_request"),
  labels: jsonb("labels"),
  updated_at: timestamp("updated_at", { withTimezone: true, mode: "string" }),
});

export type IssuesRow = typeof issues.$inferSelect;
```

```ts
import { desc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { issues } from "./db/github-drizzle.ts";

const db = drizzle(process.env.DATABASE_URL ?? "");
const recent = await db.select().from(issues).orderBy(desc(issues.updated_at)).limit(5);
```

`datatap/sqlite` works the same way, with `sqliteTable` and the `drizzle-orm/sqlite-core` builders. Drizzle 0.45 has no `node:sqlite` driver, so either use a driver such as `better-sqlite3` or `libsql` on the same file, or wrap `node:sqlite` with `drizzle-orm/sqlite-proxy` as [`examples/typed-queries.ts`](examples/typed-queries.ts) does. Each datatap type maps like this:

| datatap type | Postgres column    | `pg` returns | Drizzle `pg-core`                                   | SQLite column | `node:sqlite` returns | Drizzle `sqlite-core`          |
| ------------ | ------------------ | ------------ | --------------------------------------------------- | ------------- | --------------------- | ------------------------------ |
| `text`       | `text`             | `string`     | `text`                                              | `TEXT`        | `string`              | `text`                         |
| `bigint`     | `bigint`           | `string`     | `bigint({ mode: "bigint" })`                        | `INTEGER`     | `number`              | `integer({ mode: "number" })`  |
| `double`     | `double precision` | `number`     | `doublePrecision`                                   | `REAL`        | `number`              | `real`                         |
| `bool`       | `boolean`          | `boolean`    | `boolean`                                           | `INTEGER`     | `number` (0 or 1)     | `integer({ mode: "boolean" })` |
| `timestamp`  | `timestamptz`      | `Date`       | `timestamp({ withTimezone: true, mode: "string" })` | `TEXT`        | `string` (ISO 8601)   | `text`                         |
| `json`       | `jsonb`            | `unknown`    | `jsonb`                                             | `TEXT`        | `string`              | `text({ mode: "json" })`       |

The `IssuesRow` from `rowTypes` describes what the database driver returns, and the `IssuesRow` from `drizzleSchema` describes what Drizzle returns after its own mapping (for example `bigint` as `number` and `bool` as `boolean` on SQLite), so use the one that matches the client you query with. The row types describe the driver's default parsing. If you change it, for example with `pg.types.setTypeParser`, the generated types follow the defaults, not your parser. Every column is nullable except the primary key of a `merge` table, because a later record may leave any field out. Keys are the database column names, so `author__login` stays `author__login`. Regenerate the files when a run reports schema changes: new fields and variant columns (`<column>__v_<type>`) appear as new columns, and existing columns never change.

## When a run fails

`run` rejects with a `RunError`. It says what went wrong, whether a later run can succeed, and what already loaded:

```ts
import { RunError } from "datatap";

try {
  await pipeline.run(github, {
    onProgress: (event) => {
      if (event.kind === "batch-loaded" && event.estimatedTotal !== undefined) {
        console.log(`${event.resource}: ${event.totalRows} of ~${event.estimatedTotal}`);
      }
    },
  });
} catch (error) {
  if (!(error instanceof RunError)) throw error;

  for (const resource of error.resources) {
    console.log(resource.resource, resource.status);
  }

  if (error.retryable) {
    scheduleRetry();
  } else {
    alertSomeone(error.message, error.hint);
  }
}
```

`error.resources` lists every resource in the run, in order. `loaded` resources are committed and stay loaded, with their row counts and the run's `loadId`. The `failed` resource was rolled back. `skipped` resources did not start. `error.cause` is the underlying `ExtractError`, `DataError`, `DestinationError`, `StateError` or `CancelledError`, and each of those carries the same `kind`, `retryable` and `hint`. Aborting the run's `signal` also rejects with a `RunError`: the resource in progress is `failed` and rolled back.

| `kind`       | Meaning                                                                                                                                                                                   | `retryable` |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `auth`       | The API rejected the credentials (401, 403).                                                                                                                                              | `false`     |
| `rate-limit` | The API kept answering 429 after every retry.                                                                                                                                             | `true`      |
| `transient`  | An API network failure, timeout or 5xx that lasted through every retry in `datatap/rest`.                                                                                                 | `true`      |
| `cancelled`  | The run's `signal` was aborted.                                                                                                                                                           | `true`      |
| `data`       | The data or the request is wrong: an invalid record, malformed JSON, broken pagination, other 4xx.                                                                                        | `false`     |
| `unknown`    | Your `load` function threw an unclassified error, or the destination failed. `datatap/sqlite` and `datatap/postgres` do not classify their errors yet, so a database outage is `unknown`. | `false`     |

`retryable` means a later run can succeed without a change on your side. `datatap/rest` has already retried inside the run. A custom `load` function can classify its own errors by throwing an error with a `kind` and an optional `hint`, and can report a total with `setEstimatedTotal(count)` from its context. `datatap/rest` reports one when an `offset` paginator has a `totalPath`.

`onProgress` also receives `{ kind: "resource-failed", resource, error }` before `run` rejects.

## Guarantees and limits

- **All or nothing per resource.** A resource's rows, schema changes and incremental value commit in one transaction. If a run fails or is cancelled, that resource's changes are rolled back and the next run starts from the last committed value. Resources that finished earlier in the run stay committed.
- **No duplicates, no gaps** for records whose incremental `field` only grows. Records that sit exactly on the last loaded value are remembered, so an API that resends them on the next run (an inclusive `since=`) does not create duplicates.
- **Bounded memory.** Records are pulled from `load` one batch at a time (`batchSize`, 1,000 by default), so a large source does not have to fit in memory.
- **Long transactions.** A resource's transaction stays open while its data is extracted. On SQLite that holds the write lock for the whole run; on Postgres it is one long transaction.
- **Deletes are not detected.** A record deleted at the source stays in your table with `append` and `merge`. Use `write: "replace"` or `fullRefresh` for sources where deletions matter.
- **One resource at a time.** Resources in a run load one after another.
- **Nested arrays stay JSON.** They are stored as `json` or `jsonb` columns, not as child tables.
- **SQLite timestamps are UTC text.** SQLite has no timestamp type, so `datatap/sqlite` stores timestamps as `YYYY-MM-DDTHH:MM:SS.ffffffZ`. They sort in time order, and digits past microseconds are dropped. Postgres uses `timestamptz`.
- **Large integers on SQLite.** Integers above 2^53 are stored exactly. To read them exactly, turn on BigInt reads: `statement.setReadBigInts(true)` with `node:sqlite`, or `statement.safeIntegers()` with `better-sqlite3`. Otherwise the read throws or loses precision.

See [examples/](examples/) for runnable programs against GitHub (into SQLite and Postgres), PokéAPI, DummyJSON and a local CSV file, and [docs/architecture.md](docs/architecture.md) for how it works and what comes next.

## Development

Requirements: Node.js 26 (see `.node-version`) and the [Vite+](https://viteplus.dev/guide/) CLI (`vp`). Without the global CLI, prefix commands with `pnpm exec`.

```sh
vp install         # install dependencies, git hooks and the Effect lint patch
vp check           # format, lint and type check
vp test            # run tests
vp run knip        # find unused files, exports and dependencies
vp run -r build    # build packages and validate them with publint and attw
vp run changeset   # record a user-facing change
```

The commit hook runs `vp check --fix` on staged files. CI runs the same checks on every pull request.

See [CLAUDE.md](CLAUDE.md) for project conventions. It is written for coding agents and humans alike.

## License

MIT
