# datatap

Open-source TypeScript data ingestion library.

## Architecture judgment

- **Effect v4 internals, Promise public API.** Read `packages/core/node_modules/effect/AGENTS.md` before writing Effect code; do not rely on Effect v2/v3 memory. Public entry points take and return plain values, Promises, async iterables, and tagged error classes. First-party internals use Effect (`Context.Service` + `Layer`, `Effect.fn`/`Effect.fnUntraced`, `Schema.TaggedError`, `Clock`/`Random`/`DateTime`). Keep pure synchronous logic as plain TypeScript.
- **Destinations.** First-party destinations build an `EffectConnection` under a `Scope` and wrap it with `fromEffect` (`@datatap/core/internal`). New SQL destinations build on `@datatap/sql`. Lock waits must stop on interruption (`Effect.onInterrupt`).
- **Boundaries.** Decode untrusted external data with `Schema` at boundaries; use `Predicate` instead of hand-written type guards. Map foreign errors once at the boundary (`Effect.tryPromise`); use `Effect.ignore({ log: "Warn", message })` for best-effort cleanup.

## Testing and sign-off

- Prefer property tests (`it.effect.prop` / `it.prop` with Effect `Schema`) to example tests; place properties in `<subject>.property.test.ts` and shared arbitraries in `*.test-utils.ts`. Write an example test (`it`, `it.each`) only for one fixed exchange that no generated input describes better.
- No fixed sleeps, retries, or wall-clock timeouts in tests. Await the actual signal, or use `TestClock` in Effect tests.
- Verify new or changed tests kill observable mutants (`vp run mutate:diff`, or `STRYKER_TESTS=<spec> vp run mutate --mutate <file>` during the inner loop).
- Docker must be running for Postgres and S3 (Floci) tests.
- Sign-off: `vp check`, `vp test` (full run; `--since-last-run` is inner-loop only), `vp run knip`, `vp run verify:formal`, `vp run mutate:diff`, and `vp run verify:all` when changing core, destinations, or REST. Add a changeset (`vp run changeset`) for user-facing package changes.
- If lint fails with `Unknown plugin: 'effecttsgo'`, run `vp run prepare`.
