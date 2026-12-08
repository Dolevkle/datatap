# datatap

Open-source TypeScript library for pulling data from any source (APIs, databases, files) into the app developer's own database. Public interfaces stay Promise-based (plain values, Promises, async iterables, and tagged error classes); first-party internals use Effect v4.

## Workspace

- `packages/datatap`: umbrella package (`npm install datatap`) that only re-exports `@datatap/core` and subpaths (`rest`, `sqlite`, `postgres`, `duckdb`, `filesystem`, `filesystem/s3`). Add a subpath here when adding a package.
- `packages/core`: public API (`datatap`, `resource`), Effect engine (`src/engine`), schema inference (`src/schema`), `memory()`, and `@datatap/core/internal` (`fromEffect`, first-party only, no semver promise). Runtime-agnostic (Node, Bun, Deno, Workers).
- `packages/sql`: shared first-party SQL kit (`@datatap/sql`, no semver promise). For destinations it owns SQL statements, batching, state table, and transaction state machine (`SqlDialect` + `SqlDriver` + `sqlDestination`). For sources it owns keyset paging, the resume position and value decoding helpers (`SqlReader` + `sqlSource`). Build new SQL destinations and sources on this kit. Runtime-agnostic.
- `packages/sqlite`: SQLite destination (`sqlite`) and source (`sqliteSource`) on `node:sqlite`, built on `@datatap/sql`. Each database package has a `connection.ts` service (`SqliteDatabase`, `PostgresClient`, `DuckdbConnection`) that owns acquire and release; its destination driver and its source reader are Layers on top of it.
- `packages/postgres`: Postgres destination (`postgres`) and source (`postgresSource`) on `pg`, built on `@datatap/sql`. Tests start Postgres 17 via Testcontainers (`src/container.test-utils.ts`); **Docker must be running**.
- `packages/duckdb`: DuckDB destination (`duckdb`) and source (`duckdbSource`) on `@duckdb/node-api`, built on `@datatap/sql`. Takes an in-process per-table lock before `BEGIN` because DuckDB fails conflicting transactions instead of waiting.
- `packages/filesystem`: JSON Lines and Parquet destination written in Effect behind `fromEffect`, writing through the Promise `Storage` interface (`localDirectory()` on `node:fs`; `s3()` on optional peer `@aws-sdk/client-s3`). Tests start Floci via Testcontainers; **Docker must be running**.
- `packages/rest`: runtime-agnostic declarative REST source (`rest().resource()`). Effect `RestClient` handles fetch, auth, retries, and throttling. Tests use MSW (`src/msw.test-utils.ts`).
- `examples`: runnable programs against real APIs/files (`vpx examples/<name>.ts`), type-checked and linted but not run in tests. Update when a public API changes, and add one for each new source or destination (`workspace.contract.test.ts` fails when an umbrella subpath has no example).
- `testing`: private `@datatap/testing` package with shared conformance tests for destinations (`describeDestinationContract`) and SQL sources (`describeSourceContract`).
- `verify`: private harness for end-to-end verification (`node verify/pipeline.ts serve|run|dump|check`), formal model checkers (`verify/formal/`), and journey/mutation scripts (`verify/scripts/`, `verify/mutations/`). Keep updated with public API changes.
- `docs/architecture.md`: concepts, run lifecycle, design decisions, and roadmap. Read before changing the engine; update when a decision changes.
- Package `exports` point at `src` in workspace dev; `vp pack` writes `dist` exports into `publishConfig`, so publish with pnpm. New packages copy `packages/core` as a template.

## Commands

| Task                                | Command                                           |
| ----------------------------------- | ------------------------------------------------- |
| Install                             | `vp install`                                      |
| Format, lint, and type check        | `vp check` (`vp check --fix` to autofix)          |
| Full test suite                     | `vp test` (`vp test --coverage` for the 80% gate) |
| Inner-loop changed tests            | `vp test --since-last-run`                        |
| Stryker mutation test (single file) | `vp run mutate --mutate <file>`                   |
| Stryker across changed source files | `vp run mutate:diff`                              |
| End-to-end verify journeys          | `vp run verify:all`                               |
| Formal protocol model checks        | `vp run verify:formal`                            |
| Dead code and unused dependencies   | `vp run knip`                                     |
| Monorepo `package.json` consistency | `vp run sherif`                                   |
| Build packages (publint + attw)     | `vp run -r build`                                 |
| Record a user-facing change         | `vp run changeset`                                |

## Project skills

Repo-specific skills live in `.agents/skills` and are symlinked into `.claude/skills` (checked by `workspace.contract.test.ts`):

- `verify`: real end-to-end pipelines against a local fixture API and SQLite, Postgres, DuckDB, filesystem, and S3 destinations. Read `.agents/skills/verify/SKILL.md` and `.agents/skills/verify/features/` when changing `packages/core`, a destination, or `datatap/rest`.
- `mutation-testing`: Stryker workflow for proving Vitest tests catch observable behavior changes. Read `.agents/skills/mutation-testing/SKILL.md` whenever writing, changing, deleting, or auditing tests.
- `filesystem-commit-protocol`: BFS model checker for filesystem commit, conflict, merge rewrite, ambiguous-write recovery, orphan cleanup, and crash recovery. Read `.agents/skills/filesystem-commit-protocol/SKILL.md` whenever changing `packages/filesystem/src/{filesystem,state,local-directory,s3,storage}.ts`.
- `rest-token-cache-protocol`: BFS model checker for the OAuth2 single-flight token cache and 401 discard/retry protocol. Read `.agents/skills/rest-token-cache-protocol/SKILL.md` whenever changing `packages/rest/src/token-cache.ts` or token caching/401 retry in `packages/rest/src/client.ts`.

## Definition of done

Use `vp test --since-last-run` during the inner loop. Before saying a change is finished, make all applicable checks pass:

1. `vp check`
2. `vp test` (full run, not `--since-last-run`)
3. `vp run knip`
4. `vp run verify:formal` when touching verified filesystem or REST token-cache protocol code.
5. `vp run mutate:diff` when touching non-test files under `packages/*/src`. Close every observable `[Survived]` or `[NoCoverage]` mutant and quote the score table (CI does not run Stryker). Skip and say so if no source files changed.
6. `vp run verify:all` (or narrowed with `-- --destination ...` / `-- --no-docker`) when changing `packages/core`, a destination, or `datatap/rest`. Quote the run and dump output; add a journey to the feature map if none covers the changed behavior. Docs/tests/examples-only changes can skip `verify` (say why).
7. `vp run changeset` for any change under `packages/*` (`vp run changeset --empty` when nothing needs a release). CI runs `vp exec changeset status --since=origin/main` on pull requests.

## Rules and what enforces them

Each rule below came from a mistake that happened more than once. When you add a lint rule for a new one, add a file to `lint-canaries/` named `<plugin>.<rule>.ts` that breaks it. `workspace.contract.test.ts` lints that folder and fails when a rule stops reporting its canary.

| Rule                                                                          | Enforced by                                                                                       | Canary                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| A function that returns `Effect.gen` is an `Effect.fn` or `Effect.fnUntraced` | `effecttsgo/effect-fn-opportunity`, with `effectFn: ["untraced", "span"]` in `tsconfig.base.json` | `lint-canaries/effecttsgo.effect-fn-opportunity.ts` |
| No comments in code                                                           | `landmines/no-comments`                                                                           | `lint-canaries/landmines.no-comments.ts`            |
| Tests do not replace a dependency with `vi.mock`                              | `landmines/no-test-doubles`                                                                       | `lint-canaries/landmines.no-test-doubles.test.ts`   |
| Only `datatap.ts` and `internal.ts` in `packages/core/src` run an Effect      | `no-restricted-properties` in `vite.config.ts`                                                    | none, the rule is scoped to a path                  |
| `packages/core`, `packages/sql`, and `packages/rest` import no `node:` module | `no-restricted-imports` in `vite.config.ts`                                                       | none, the rule is scoped to a path                  |
| A change under `packages/*` has a changeset                                   | `changeset status` in CI                                                                          |                                                     |
| Every umbrella subpath has an example                                         | `workspace.contract.test.ts`                                                                      |                                                     |
| Public declarations expose no Effect type                                     | `workspace.contract.test.ts`                                                                      |                                                     |
| Every package is assigned to a CI shard                                       | `verify/affected.ts` throws and names the list                                                    |                                                     |

## Testing judgment

Linters enforce test file naming, `vite-plus/test` imports, no test doubles, no comments, and no `setTimeout`/`msw` `delay`/`Effect.runPromise` in tests. Beyond what lint checks:

- Prefer property tests to example tests. Describe inputs as an Effect `Schema`, write `it.effect.prop` or `it.prop` from `@effect/vitest`, and assert a rule holding for all generated inputs. Put properties in `<subject>.property.test.ts` and shared arbitraries in `*.test-utils.ts` (`packages/core/src/property.test-utils.ts` is the model). Write an example test (`it`, `it.each`) only for one fixed exchange that no generated input describes better.
- No fixed sleeps, retries, or wall-clock timeouts in tests. Await the actual signal, or use `TestClock` in Effect tests.
- Every new or changed test must kill an observable mutant; before deleting or merging a test, run Stryker with and without it.
- Tests run with `isolate: false` and shuffled file and test order, so test files share worker processes. Reset all cross-file state after every file: call `listenDuringTests()` in REST tests, close database pools and remove temp directories in `afterEach`/`afterAll`, use unique schemas or buckets per test, and restore any `process.env` or global change.

## Effect v4 conventions

Before writing Effect code, read `packages/core/node_modules/effect/AGENTS.md` completely (and search `packages/core/node_modules/effect/src` for uncovered APIs). Do not rely on Effect v2/v3 memory. Follow `packages/core/src/engine` as the reference:

- **Services and facades.** Model engine dependencies as `Context.Service` classes with a static `layer`. Only a package's public facade (`datatap.ts`, `rest.ts`) provides layers. Lint allows `Effect.run*` only in `packages/core/src/datatap.ts` and `packages/core/src/internal.ts`; other packages cross to a Promise with `run` or `fromEffect` from `@datatap/core/internal`.
- **Tracing vs hot paths.** Use `Effect.fn("Name")` where a tracing span helps (one per pipeline step) and `Effect.fnUntraced` in hot paths and helpers.
- **Boundaries.** Decode untrusted external data with `Schema` and use `Predicate` instead of hand-written type guards. Map foreign errors once at the boundary (`Effect.tryPromise({ try, catch })`), never deep inside logic.
- **Resources and cleanup.** Manage resources with `Effect.acquireRelease` or `Effect.acquireUseRelease`. Never swallow failures silently; use `Effect.ignore({ log: "Warn", message })` for best-effort cleanup.
- **Destinations.** First-party destinations build an `EffectConnection` under a `Scope` and wrap it with `fromEffect`; map driver throws with `attempt` or `attemptPromise`. Lock waits must stop on interruption (`Effect.onInterrupt`). Keep `memory()` plain Promise code as the in-repo public-interface example.
- **Plain functions stay plain.** Keep pure synchronous logic (naming, fingerprinting, cursor comparison) as ordinary TypeScript.
- If lint fails with `Unknown plugin: 'effecttsgo'`, run `vp run prepare`.
