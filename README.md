<img src="assets/icon.svg" width="64" height="64" alt="">

# datatap

Tap into any data source from TypeScript. datatap pulls data from APIs, databases and files into your own database, with incremental sync, schema inference and typed tables.

> Early development. Nothing is published yet.

## Quick start

```sh
npm install datatap
```

`datatap` brings the core, `datatap/rest` and `datatap/sqlite`, none of which need another package. `datatap/postgres` runs on the `pg` driver, which you install only if you load into Postgres:

```sh
npm install datatap pg
npm install -D @types/pg   # TypeScript, when you pass your own Pool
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

`sqlite()` also takes `busyTimeoutMs`, how long a run waits for another run's write lock on the same file (5000 by default).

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

### Files and S3

`datatap/filesystem` writes JSON Lines or Parquet files instead of database rows, to a local directory or to any S3-compatible object storage:

```ts
import { createPipeline } from "datatap";
import { filesystem, localDirectory } from "datatap/filesystem";
import { s3 } from "datatap/filesystem/s3";
import { S3Client } from "@aws-sdk/client-s3";

const local = filesystem({ storage: localDirectory("lake"), format: "parquet" });

const lake = filesystem({
  storage: s3({ bucket: "my-lake", prefix: "raw", client: new S3Client({ region: "eu-west-1" }) }),
  format: "parquet",
});
```

`s3()` needs `@aws-sdk/client-s3` 3.700.0 or later (the first version with conditional writes), which you install only if you write to S3. Credentials, region and endpoint come from the `S3Client` you pass, or from the AWS SDK's default chain (environment, profile, SSO, IAM role) when you pass none. Set `endpoint` and `forcePathStyle` on the client for Cloudflare R2, MinIO and other S3-compatible services.

Each run writes `<table>/<loadId>-<random>.parquet` files and updates one state object, `_datatap/<pipeline>.json`, which lists the committed files of every table. Query the files with DuckDB, Polars or Spark. Pick `datatap/sqlite` or `datatap/postgres` instead when you need `merge` or want to query tables with SQL directly.

### Dependent resources

Some endpoints need a field of another record, such as the comments of each issue. Name that other resource as the `parent` and put the field in the path:

```ts
const github = restApi({
  name: "github",
  client: { baseUrl: "https://api.github.com/repos/dlt-hub/dlt" },
  resources: [
    { name: "issues", endpoint: { path: "issues", params: { state: "all" } } },
    {
      name: "comments",
      parent: { resource: "issues", include: ["id"] },
      endpoint: "issues/{number}/comments",
    },
  ],
});
```

`comments` fetches `issues/<number>/comments` once for each issue, in the order of the `issues` endpoint, and pages through each answer with its own paginator. It has its own table, cursor and `incremental` option like any other resource. Each comment row gets `_issues_id`, the `id` of its issue.

- If the parent's `map` drops a record (returns `undefined`), its children are neither fetched nor stored, so every child row has its parent in the parent's table. A `map` runs on each parent record once for the parent and once more for each child that fetches it, so keep it free of side effects.
- `{number}` and `{user.login}` read the parent record as the API sent it, before the parent's `map`. A string, number or boolean fills the placeholder and is URL-encoded, so one value is always one path segment. A missing, `null`, object or array value, an empty string, or a value that is `.` or `..`, fails the run with a `data` error that names the resource, the placeholder and the URL of the parent's page. So does an integer beyond `Number.MAX_SAFE_INTEGER`, because parsing the JSON response already rounded it and the child would fetch another record's URL. Use a field the API sends as a string for such IDs.
- `include` lists parent fields (`id`, `user.login`). Each one is added to every child record as `_<parent resource>_<field>`, after the child's `map`. A field the parent lacks becomes `null`. If `map` already produced that key, the run fails instead of overwriting it.
- A parent can have a parent. `restApi()` throws a `TypeError` for an unknown parent, a cycle (a resource that is its own ancestor), a placeholder in a resource with no `parent`, and a `parent` with no placeholder in the path.
- The child fetches the parent's endpoint again, with the parent's `params`, `dataPath` and paginator but without the parent's incremental parameter. This costs one more pass over the parent's endpoint, and it lets every resource keep its own transaction and cursor. Requests of parent and child share one `requestsPerSecond` budget.
- A dependent resource reports no `estimatedTotal`, because the total of one parent's children is not the total of the resource.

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

`error.resources` lists every resource in the run, in order. `loaded` resources are committed and stay loaded, with their row counts and the run's `loadId`. The `failed` resource was rolled back. `skipped` resources did not start. `error.cause` is the underlying `ExtractError`, `DataError`, `DestinationError`, `StateError` or `CancelledError`, and each of those carries the same `kind`, `retryable` and `hint`. Aborting the run's `signal` also rejects with a `RunError`: the resource in progress is `failed` and rolled back, and the resources after it are `skipped`. A cancel does not interrupt a commit. If the destination was already committing the resource in progress and the commit completes, that resource is `loaded`, so the list always matches what your database holds. If every resource committed, `run` resolves instead.

| `kind`       | Meaning                                                                                                                                                                                                                    | `retryable` |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `auth`       | The API rejected the credentials (401, or 403 without rate-limit headers), or the database did: a wrong Postgres user or password, a missing Postgres privilege, a SQLite file or directory that cannot be written.        | `false`     |
| `rate-limit` | The API kept answering 429, or 403 with `Retry-After` or `X-RateLimit-Remaining: 0` (as GitHub does), after every retry.                                                                                                   | `true`      |
| `transient`  | An API network failure, timeout or 5xx that lasted through every retry in `datatap/rest`, or the database was unavailable: a refused or dropped Postgres connection, a SQLite write lock still held after `busyTimeoutMs`. | `true`      |
| `cancelled`  | The run's `signal` was aborted.                                                                                                                                                                                            | `true`      |
| `data`       | The data or the request is wrong: an invalid record, malformed JSON, broken pagination, other 4xx, or a value the database rejects (a constraint, a type, a size).                                                         | `false`     |
| `unknown`    | Your `load` function threw an unclassified error, or the destination failed in a way datatap does not recognize, such as a SQLite path that cannot be opened.                                                              | `false`     |

`retryable` means a later run can succeed without a change on your side. `datatap/rest` has already retried inside the run. A custom `load` function can classify its own errors by throwing an error with a `kind` and an optional `hint`, and can report a total with `setEstimatedTotal(count)` from its context. `datatap/rest` reports one when an `offset` paginator has a `totalPath`.

`onProgress` also receives `{ kind: "resource-failed", resource, error }` before `run` rejects.

## Guarantees and limits

- **All or nothing per resource.** A resource's rows, schema changes and incremental value commit in one transaction. If a run fails, or is cancelled before the resource's commit, that resource's changes are rolled back and the next run starts from the last committed value. Resources that finished earlier in the run stay committed.
- **No duplicates, no gaps** for records whose incremental `field` only grows. Records that sit exactly on the last loaded value are remembered, so an API that resends them on the next run (an inclusive `since=`) does not create duplicates.
- **Bounded memory.** Records are pulled from `load` one batch at a time (`batchSize`, 1,000 by default), so a large source does not have to fit in memory.
- **Long transactions.** A resource's transaction stays open while its data is extracted. On SQLite the transaction takes the file's write lock when the first batch is written, and holds it until the commit. A second run on the same file waits for the lock for up to `busyTimeoutMs` (5000 by default, set with `sqlite({ path, busyTimeoutMs })`), then fails with a `transient` error. `0` fails at once. The wait does not block your app's event loop. On Postgres it is one long transaction.
- **Deletes are not detected.** A record deleted at the source stays in your table with `append` and `merge`. Use `write: "replace"` or `fullRefresh` for sources where deletions matter.
- **One resource at a time.** Resources in a run load one after another.
- **Nested arrays stay JSON.** They are stored as `json` or `jsonb` columns, not as child tables.
- **SQLite timestamps are UTC text.** SQLite has no timestamp type, so `datatap/sqlite` stores timestamps as `YYYY-MM-DDTHH:MM:SS.ffffffZ`. They sort in time order, and digits past microseconds are dropped. Postgres uses `timestamptz`.
- **Large integers on SQLite.** Integers above 2^53 are stored exactly. To read them exactly, turn on BigInt reads: `statement.setReadBigInts(true)` with `node:sqlite`, or `statement.safeIntegers()` with `better-sqlite3`. Otherwise the read throws or loses precision.
- **Files on the filesystem destination.** It cannot update rows in place, so `write: "merge"` fails with a `data` error. The data files are written first and the state object last, with a conditional write, so two overlapping runs that load the same resource cannot both commit: the later one fails as `transient` and removes its files. Runs that load different resources of one pipeline both commit. A reader that follows the `files` list in the state object sees exactly the committed data. A reader that globs a table's folder can see the files of a run that failed while writing state, so it can see duplicates (never gaps); `_datatap_load_id` tells loads apart.
- **Interrupted uploads on the filesystem destination.** A run that is killed leaves its unfinished upload behind, outside the table folders: an incomplete multipart upload on S3, a file in `_datatap/tmp/` on a local directory. Neither is visible to readers. On S3, add a lifecycle rule that aborts incomplete multipart uploads after a day, because S3 bills for their parts. On a local directory, delete the files in `_datatap/tmp/` when no run is active.
- **Names before this release.** Earlier development builds dropped non-ASCII letters from table, column and primary key names (`café` became `caf`) and keyed cursors by resource name. Those names now keep their letters and cursors are keyed by table name, so data stored under an old name stays where it is, an old cursor is not read, and a `merge` table whose old key name changes fails until you drop it.

See [examples/](examples/) for runnable programs against GitHub (into SQLite and Postgres), PokéAPI, DummyJSON and a local CSV file (into SQLite and into Parquet files), and [docs/architecture.md](docs/architecture.md) for how it works and what comes next.

## Development

Requirements: Node.js 26 (see `.node-version`) and the [Vite+](https://viteplus.dev/guide/) CLI (`vp`). Without the global CLI, prefix commands with `pnpm exec`.

```sh
vp install         # install dependencies, git hooks and the Effect lint patch
vp check           # format, lint and type check
vp test            # run tests
vp run knip        # find unused files, exports and dependencies
vp run mutate --mutate <file>  # list code changes no test notices (Stryker)
vp run -r build    # build packages and validate them with publint and attw
vp run changeset   # record a user-facing change
```

The commit hook runs `vp check --fix` on staged files. CI runs the same checks on every pull request.

See [CLAUDE.md](CLAUDE.md) for project conventions. It is written for coding agents and humans alike.

## License

MIT
