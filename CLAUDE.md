# datatap

An open-source TypeScript library for pulling data from any source (APIs, databases, files) into the app developer's own database. The rule for Effect: public interfaces stay Promise-based (plain Promises, async iterables and the tagged error classes), and first-party internals may use Effect. The engine, `datatap/rest` and the SQLite and Postgres destinations run on Effect inside.

## Workspace

- `packages/datatap`: the umbrella package users install (`npm install datatap`). It only re-exports: `datatap` is `@datatap/core`, and `datatap/rest`, `datatap/sqlite`, `datatap/postgres`, `datatap/duckdb`, `datatap/filesystem` and `datatap/filesystem/s3` are the other packages. Examples import from it. When you add a package, add a subpath here.
- `packages/core`: the public API (`datatap`, `resource`), the Effect engine in `src/engine`, schema inference in `src/schema`, the `memory()` destination, and `src/internal.ts`. That file is published as `@datatap/core/internal` for first-party packages only, carries no semver promise, and is not re-exported by `datatap`. Its `fromEffect` turns an Effect destination into the public Promise `Destination`. Published as `@datatap/core`. It must stay runtime-agnostic (Node, Bun, Deno, Cloudflare Workers), so `node:*` imports are banned there by lint.
- `packages/sql`: the shared SQL destination kit, published as `@datatap/sql` for first-party packages only, with no semver promise, like `@datatap/core/internal`. It owns every SQL statement, insert batching, the state table and the transaction state machine. A SQL database supplies a `SqlDialect` (quoting, types, placeholders, value conversion) and a `SqlDriver` layer (`execute`, `query`, `open`), and `sqlDestination` wraps them with `fromEffect`. Runtime-agnostic, like core. A new SQL destination goes on this kit.
- `packages/sqlite`: the SQLite destination on `node:sqlite`, published as `@datatap/sqlite`. Built on `@datatap/sql`, so `sqlite()` still returns the Promise-based `Destination`.
- `packages/postgres`: the Postgres destination on `pg`, published as `@datatap/postgres`. Built on `@datatap/sql`, like SQLite. Its tests start a real Postgres 17 with Testcontainers from `src/container.test-utils.ts` (Vitest global setup), so **Docker must be running** for `vp test`. Each test uses its own random schema.
- `packages/duckdb`: the DuckDB destination on `@duckdb/node-api`, published as `@datatap/duckdb`. Built on `@datatap/sql`. DuckDB fails a conflicting transaction instead of waiting, so the driver takes an in-process lock per table before `BEGIN`.
- `packages/filesystem`: the filesystem destination (JSON Lines or Parquet files), published as `@datatap/filesystem`. Written in Effect behind `fromEffect`. It writes through the public Promise `Storage` interface; `localDirectory()` uses `node:fs` and `s3()` (subpath `./s3`) uses the optional peer `@aws-sdk/client-s3`. Its tests start Floci, an S3 emulator, with Testcontainers from `src/container.test-utils.ts`, so **Docker must be running**. Each test uses its own temp directory or bucket.
- `packages/rest`: the declarative REST source (`rest`, whose `resource()` builds typed resources), published as `@datatap/rest`. Runtime-agnostic: it uses only `fetch`. Effect runs inside, with the `RestClient` service in `client.ts` handling fetch, auth, retries and throttling. Tests use MSW through `src/msw.test-utils.ts`.
- `examples`: private workspace package of runnable programs that hit real APIs and files (`vpx examples/<name>.ts`). They are type-checked and linted but not run in tests, because they need the network. Update them when a public API changes, and add one for each new source or destination.
- `testing`: private workspace package (`@datatap/testing`) holding the shared destination conformance suite (`describeDestinationContract`), which runs every destination against `memory()` as a differential oracle plus 64-bit integer, adversarial text, and timestamp boundary properties.
- `verify`: private workspace package holding the harness behind the `verify` skill (`node verify/pipeline.ts serve|run|dump|check`). It is a test tool, not an example. It lives outside `examples` and `.agents` so `vp check` type-checks it against the public API and knip covers it. When a public API changes, fix it together with the examples.
- `docs/architecture.md`: concepts, the run lifecycle, design decisions and the roadmap. Read it before changing the engine, and update it when a decision changes.
- Package `exports` point at `src` for workspace development. `vp pack` (tsdown `devExports`) writes the `dist` exports into `publishConfig`, so publish with pnpm.
- New packages go in `packages/<name>` with their own `package.json`, `tsconfig.json` (extending `../../tsconfig.base.json`) and `vite.config.ts` (`pack` + `test` blocks). Copy `packages/core` as the template.

## Commands

| Task                                    | Command                                           |
| --------------------------------------- | ------------------------------------------------- |
| Install                                 | `vp install`                                      |
| Format, lint and type check             | `vp check` (`vp check --fix` to autofix)          |
| Test                                    | `vp test` (`vp test --coverage` for the 80% gate) |
| Test only what changed since last run   | `vp test --since-last-run`                        |
| Show which code changes the tests miss  | `vp run mutate --mutate <file>` (Stryker)         |
| Run Stryker on all changed source files | `vp run mutate:diff`                              |
| Run all end-to-end verify journeys      | `vp run verify:all`                               |
| Run formal protocol model checks        | `vp run verify:formal`                            |
| Dead code and unused dependencies       | `vp run knip`                                     |
| Monorepo `package.json` consistency     | `vp run sherif`                                   |
| Build packages (runs publint and attw)  | `vp run -r build`                                 |
| Record a user-facing change             | `vp run changeset`                                |

## Definition of done

While you work, run `vp test --since-last-run` after each change. It reruns only the test files whose imports, setup files or snapshots changed since their last run, plus any file that failed last time. Its state lives in `node_modules/.vite/vitest`, and the first run covers everything.

Run all of these and make them pass before saying a change is finished:

1. `vp check`
2. `vp test`. The full run is required here: `--since-last-run` is for the inner loop, not for sign-off.
3. `vp run knip`
4. `vp run mutate:diff` to run Stryker across every modified or untracked source file under `packages/*/src` against `origin/main` with the whole suite (no `STRYKER_TESTS`). It starts temporary Postgres and Floci containers automatically when needed and exits 0 if no source files changed. Read every `[Survived]` and `[NoCoverage]` mutant, close each one a caller could notice, and quote the score table in your report or PR. Skip this step when the change touches no file under `packages/*/src` other than tests, and say so.

CI runs steps 1 to 3, tests on Node 22, 24 and 26, a package build, and `vp run verify:all`. It does not run Stryker, so step 4 happens only here.

Tests, lint and knip check the code. They do not show what an app developer sees, so a change to `packages/core`, a destination or `datatap/rest` also needs a real run through the `verify` skill (`.agents/skills/verify`). It runs real pipelines against a local fixture API and real SQLite, Postgres, DuckDB, filesystem and S3 destinations, kills or fails them mid-run, and dumps the stored rows, cursors and state:

1. Read `.agents/skills/verify/SKILL.md` and the feature map in `.agents/skills/verify/features/`.
2. Run `vp run verify:all` (or narrow with `-- --destination sqlite|duckdb|filesystem|filesystem-parquet|postgres|s3` or `-- --no-docker`). Each journey checks its own end state and prints `PASS` or `FAIL` per check; the command exits non-zero on any `FAIL`.
3. Quote the run output and the `dump` output in your report or PR. A green test suite alone is not a proof.
4. If no journey covers the changed behavior, add one to the feature map in the same change, then run it.

A change that only touches docs, tests or examples can skip `verify`. Say that you skipped it and why.

When you add or change a test, prefer a property test (see Rules), and prove it can fail with the `mutation-testing` skill (`.agents/skills/mutation-testing`): loop with `STRYKER_TESTS=<the spec> vp run mutate --mutate <the source file it guards>` (seconds), close the survivors a caller could notice, then run once without `STRYKER_TESTS` and quote that score table in your report or PR. Before you delete or merge a test, run the full mode with and without the test.

## Project skills

Six project skills live in `.agents/skills`, which Codex and other agents read. Each one is symlinked into `.claude/skills` for Claude Code. `systematic-debugging` and `verification-before-completion` are copied from [obra/superpowers](https://github.com/obra/superpowers) at commit `22f0b46` (MIT, see `.agents/skills/LICENSE-superpowers`). To add a shared skill, put its folder in `.agents/skills/<name>` and run `ln -s ../../.agents/skills/<name> .claude/skills/<name>`. A Claude-only skill can go directly in `.claude/skills`.

- `verification-before-completion`: before claiming anything is done, fixed or passing, run the command that proves it and read the output. Here that means `vp check`, `vp test`, `vp run knip`, Stryker on the changed source files, and the `verify` journeys the change touches.
- `verify`: drives datatap the way an app developer does, with real runs against a local fixture API and real SQLite, Postgres and DuckDB databases. Written for this repo, not copied from superpowers. See the definition of done for when it is required.
- `mutation-testing`: proves that a test can fail. Stryker breaks a source file in many small ways and lists each change no Vitest test noticed. Written for this repo. Use it whenever you write, change, delete or audit tests.
- `filesystem-commit-protocol`: formally verifies the filesystem destination's commit, conflict, replace, and crash-cleanup protocol with an explicit-state BFS model checker (`vp run verify:formal`). Use whenever changing `packages/filesystem/src/filesystem.ts`, `local-directory.ts`, `s3.ts`, or `storage.ts`.
- `rest-token-cache-protocol`: formally verifies the OAuth2 single-flight token cache and 401 retry protocol with an explicit-state BFS model checker (`vp run verify:formal`). Use whenever changing `packages/rest/src/token-cache.ts` or token caching/401 retry in `packages/rest/src/client.ts`.
- `systematic-debugging`: for any bug or failing test, find the root cause before changing code. In this repo the lint rules win over its supporting docs: run tests with `vp test`, and await real signals or use `TestClock` instead of polling with timeouts.

## Rules

The linters enforce most of these, and each error message says what to do instead. Fix the code; do not silence the rule.

- Never add `oxlint-disable`, `@ts-expect-error`, `any`, or `as` casts to get past a check. If a rule seems wrong for a case, stop and ask.
- No comments in code: no prose, no TSDoc, no `// WARNING:`, no `@ts-` directives. Lint rejects all of them. Make the code say it with names and types; put rationale in the PR description and user-facing explanations in `README.md`, `docs/` and `examples/`.
- Tests sit next to their subject as `*.test.ts`. Shared setup goes in `*.fixture.ts` or `*.test-utils.ts`.
- Prefer property tests to example tests. Describe the inputs as an Effect `Schema`, write the test as `it.effect.prop` or `it.prop` from `@effect/vitest`, and assert a rule that holds for every generated input: the rows stored, the requests sent, the error kind. Put a file of properties in `<subject>.property.test.ts`, and shared arbitraries in `*.test-utils.ts` (`packages/core/src/property.test-utils.ts` is the model). Write an example test (`it`, `it.each`) only for one fixed exchange that no generated input describes better, such as a single protocol trace. When an `it.each` table grows past a few rows, it is a property waiting to be written.
- Every new or changed test must kill a mutant. Run Stryker on the source file it guards, as the `mutation-testing` skill describes. A test that kills nothing new protects nothing the suite did not already protect.
- No test doubles: no `vi.mock`, no `vi.fn(impl)`, no stubbed globals. Use the real implementation, provide test services through Effect `Layer`s, and use MSW for HTTP.
- No fixed sleeps, retries or raised timeouts in tests. Await the actual signal, or use `TestClock` in Effect tests.
- Tests run with `isolate: false` and shuffled file and test order, so test files share worker processes. Reset all cross-file state after every file: call `listenDuringTests()` in REST tests so MSW resets handlers in `afterEach` and closes in `afterAll`, close database pools and remove temp directories in `afterEach`/`afterAll`, use unique schemas or buckets per test, and restore any `process.env` or global change in `afterEach`/`afterAll`.
- Write Effect tests with `@effect/vitest` (`it.effect`, `it.layer`). Write plain tests with `vite-plus/test`. Do not import from `vitest` directly.
- Types are strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `strict-boolean-expressions`). Narrow values; do not assert them.
- Dependencies use the pnpm catalog (`catalogMode: strict`). Add them with `vp add <pkg>` so the version lands in `pnpm-workspace.yaml`.
- Add a changeset for any change that affects a published package.

## Effect

This repository uses Effect v4. Before writing any Effect code, read `packages/core/node_modules/effect/AGENTS.md` completely and follow its links when needed. For APIs the guide does not cover, search the source in `packages/core/node_modules/effect/src`. Do not rely on memory of Effect v2 or v3 APIs.

### Effect conventions

`packages/core/src/engine` is the reference. Follow it:

- **Dependencies are services.** Model anything the engine talks to as a `Context.Service` class with a static `layer`, as in `engine/client.ts`. Engine code gets it with `yield* Service`. Only a package's public facade (`datatap.ts` in core, `rest.ts` in rest) provides layers and runs Effects.
- **Functions that return an Effect use `Effect.fn("Name")`** when a tracing span helps (one per pipeline step), or `Effect.fnUntraced` in hot paths and helpers. Never write a function that only wraps and returns `Effect.gen`.
- **Errors are `Schema.TaggedError` classes with a brand**, defined in `errors.ts`. Fail with `return yield* new SomeError({...})`. Map foreign errors once, at the boundary where they enter (`Effect.tryPromise({ try, catch })`), never deep inside the logic.
- **Parse at boundaries.** Use `Schema` to decode anything from outside the process (stored state, API responses), and `Predicate` for runtime checks. Do not hand-write `isRecord` helpers.
- **Use `Clock`, `Random` and `DateTime`** in Effect code instead of `Date.now()` and `Math.random()`, so tests can control them.
- **Manage resources with `Effect.acquireRelease` or `Effect.acquireUseRelease`.** Never swallow a failure silently. A best-effort cleanup uses `Effect.ignore({ log: "Warn", message })`.
- **Keep Effect out of public signatures.** Public functions and interfaces take and return plain values, Promises and async iterables. The tagged error classes are the one exception. `@datatap/core/internal` is not public API: only datatap's own packages import it.
- **First-party destinations are Effect, third-party ones are Promises.** Write a first-party destination as an `EffectConnection` under a `Scope` and wrap it with `fromEffect`. Map driver throws with `attempt` or `attemptPromise`. A lock wait stops on interruption (`Effect.onInterrupt`), because `fromEffect` turns the public `AbortSignal` into interruption. `memory()` stays plain Promise code: it is synchronous, and it is the in-repo example of the public interface.
- **Plain functions stay plain.** Pure, synchronous logic (naming, fingerprinting, cursor comparison) stays as ordinary TypeScript, not wrapped in Effect.

The Effect diagnostics (floating effects, missing error or context channels, deprecated APIs) run inside `vp check` through a patched Oxlint. The patch runs in the root `prepare` script. If lint fails with `Unknown plugin: 'effecttsgo'`, run `vp run prepare`.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
