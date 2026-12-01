---
name: mutation-testing
description: Prove that datatap's Vitest tests can fail. Runs Stryker (`vp run mutate --mutate <file>`) to break a source file in many small ways (flip a condition, empty a block, swap `some` for `every`) and lists every change no test noticed. Use when you write or change a test, before you delete or merge a test, when you audit the tests of a file or package, or when someone asks whether a test actually checks anything.
---

# Mutation testing

A green test proves nothing until you have seen it fail for the reason it exists. Stryker automates that: it makes one small change to the source at a time (a mutant), runs the tests that import the file, and reports each mutant the tests did not kill. A surviving mutant is a behavior change the suite cannot see.

Paths below are relative to the repo root. Run everything from the repo root.

## Run it

While you write or edit a test, mutate the source file it guards and run only that spec:

```sh
STRYKER_TESTS=packages/core/src/engine/fingerprint.test.ts vp run mutate --mutate packages/core/src/engine/fingerprint.ts
```

- `STRYKER_TESTS` takes repo-relative spec paths, comma-separated. Only those specs run, and only their packages start. A spec outside `packages/postgres` needs no database. This is the edit loop: 3 to 15 seconds for one file (`fingerprint.ts` 3 s, `incremental.ts` 6 s, `postgres.ts` 10 s, `client.ts` 14 s).
- `--mutate` takes a file, a comma-separated list, or a glob (`'packages/rest/src/*.ts'`, quoted). Without it, Stryker mutates every source file in every package: that is an audit, not the edit loop.
- Without `STRYKER_TESTS`, every test file that imports the mutated file runs, through any package: a core file that only the SQLite or Postgres tests reach is still tested by them. One file takes 15 to 30 seconds. Use this mode to see what the whole suite catches: before you delete or merge a test, and for audits. A survivor in spec mode may be killed by another spec, so check it in this mode before you add a near-duplicate test.
- **Postgres.** The Postgres tests import much of `packages/core`, so they belong in most runs without `STRYKER_TESTS`. Stryker runs several Vitest workers and restarts one after every timed-out mutant, and each start would launch its own Testcontainers database. So the Stryker config refuses to run the Postgres tests until you give all workers one database:

  ```sh
  export DATATAP_TEST_DATABASE_URL="$(.agents/skills/verify/scripts/postgres.sh up)"
  vp run mutate --mutate <file>
  .agents/skills/verify/scripts/postgres.sh down
  ```

  Sharing is safe: each test creates its own random schema, and every advisory lock key includes the schema. Without Docker, leave the Postgres tests out and say so in your report: `STRYKER_PROJECTS=core,sqlite,rest,datatap vp run mutate --mutate <file>`.
- The full report is `reports/mutation/mutation.html`. `.stryker-tmp/` and `reports/` are git-ignored. Stryker works in a copy of the repo in `.stryker-tmp/` and never edits your working tree.

## Read the output

Each mutant the tests missed prints as a two-line diff with its location:

```text
[Survived] EqualityOperator
packages/core/src/engine/fingerprint.ts:10:55
-   const byCodePoint = (left: string, right: string) => (left < right ? -1 : 1);
+   const byCodePoint = (left: string, right: string) => (left <= right ? -1 : 1);
```

- `[Survived]`: a test ran the code and did not check the result. Add an assertion that fails for this mutant.
- `[NoCoverage]`: no test runs this code. Add a case that reaches it, or ask whether the code still has a caller.
- `Timeout` counts as killed. It is usually a loop or a retry the mutant made endless.
- The run ends with a score table per file. On a big file, pipe through `grep -A3 '^\[Survived\]'` or `tail -12`.

What Stryker does not mutate, by config (`stryker.config.json`):

- String literals. Error tags, span names, SQL text and messages are not mutated, so do not write an assertion on a message only to kill a mutant. SQL is checked by tests that assert on the stored rows.
- Static code that runs once at import (`ignoreStatic`), such as module-level schemas and constants.
- Test files, `*.test-utils.ts` and `*.fixture.ts`.

## The loop for a new or changed test

1. Write the test next to its subject, following the rules in `CLAUDE.md` (no test doubles, `TestClock` instead of sleeps, `@effect/vitest` for Effect code).
2. Run `STRYKER_TESTS=<the spec> vp run mutate --mutate <the source file it guards>`.
3. For each survivor, decide whether a caller could notice it:
   - **Yes:** add the assertion at the boundary that owns the behavior, through the public or internal API that production code uses. Prefer a new row in an existing `it.each` or a property in an existing `it.prop` over a near-copy of a test. Boundaries such as cursor ties and timestamp offsets are what the property tests (`*.property.test.ts`) are for.
   - **No:** leave it. Equivalent code (the example above sorts unique keys, so `<` and `<=` give the same order), logging, and exact numeric boundaries that no real input reaches.
4. Rerun. Stop when what survives is not observable. There is no target score.
5. Once, at the end, run without `STRYKER_TESTS` and quote that table: it is what the whole suite catches.

A test that kills no new mutant protects nothing that the suite did not already protect. Ask what it is for before you keep it.

## Before you delete or merge a test

Run `vp run mutate --mutate <the files it covers>` with the test and without it. Any mutant that survives only without it is something only this test catches: move that assertion to the test you keep, then delete. Stryker stops at the first failing test, so its `killedBy` list under-counts. Use the with-and-without runs, not that list.

## Auditing a file or a package

1. Run `vp run mutate --mutate '<glob>'` and save the score table as the baseline.
2. Rank files by survived plus no coverage. The engine (`packages/core/src/engine`), the destinations and the REST pagination and retry code come before helpers.
3. Read the survivors before you write tests. A survivor in code with no production caller is a reason to delete the code, not to add a test.
4. Add tests one hotspot at a time with the loop above, and put the before and after tables in the PR.

## How this relates to `verify`

The `verify` skill has its own mutation check: `.agents/skills/verify/scripts/mutate.sh` applies hand-written bug patches and runs the end-to-end journeys against real databases. It proves the journeys catch known, named bugs. Stryker generates many small mutants and runs the Vitest suite. It proves that the unit and integration tests check the code they run. Use both: Stryker while you write tests, `verify` for the run lifecycle.

## In your report or PR

Quote the command and the score table for the files you touched, before and after. Name each survivor you left and say why no caller can observe it. If you left out the Postgres package, say so.
