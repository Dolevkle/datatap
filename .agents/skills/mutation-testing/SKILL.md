---
name: mutation-testing
description: Run Stryker mutation testing against datatap source files to prove Vitest tests catch observable behavior changes.
---

# Mutation testing

Inner loop on one spec and source file:

```sh
STRYKER_TESTS=packages/core/src/engine/fingerprint.test.ts vp run mutate --mutate packages/core/src/engine/fingerprint.ts
```

Sign-off across all changed source files (starts temporary Postgres/Floci containers automatically):

```sh
vp run mutate:diff
```

For each `[Survived]` or `[NoCoverage]` mutant:
- Observable by a caller: add an assertion or property test at the boundary owning that behavior.
- Equivalent or unobservable (e.g. logging, unreachable branch): leave it and note why.
- No production caller: delete the dead code instead of adding a test.

Before deleting or merging a test, run `vp run mutate --mutate <files>` with and without the test to confirm no unique mutant escapes.
