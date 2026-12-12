---
name: clickhouse-commit-protocol
description: Formally verify the ClickHouse destination commit protocol in packages/clickhouse/src/protocol.ts (compare-and-set marker tables, per-run stage tables, claim-time settle, idempotent apply, ambiguous marker writes, rollback) with a TLA+ model checked by TLC. Use whenever changing packages/clickhouse/src/protocol.ts, names.ts, marker.ts, stage.ts or the statements and failure kinds that protocol.ts depends on (CommitNotApplied, StateConflict, code 57 handling), or when investigating a lost or duplicated ClickHouse row, a leftover stage table, a recorded commit whose rows never appear, or two overlapping runs of one table.
---

# ClickHouse commit protocol verification

`packages/clickhouse` loads into a database with no transactions, no upsert and no locks. A run stages its rows in a table of its own, records the commit by creating a marker table `_datatap_state__<table>__v<n+1>` (a `CREATE TABLE` without `IF NOT EXISTS` fails with code 57 when the name exists, so it is an atomic create-if-absent), and then moves the stage into the target with one `MOVE PARTITION` or `REPLACE PARTITION` statement. The next claim of the table finishes any move that a dead run left behind. A delete is a row of the stage too, a tombstone flagged `_datatap_deleted = 1` that carries the commit's version in `_datatap_version`, so the same move applies it and nothing in the commit protocol is special for deletes. Unit and property tests cover single traces and sampled interleavings against a real server. This check explores every interleaving of whole statements of three writers, over appends, replaces, upserts and deletes.

## Tool choice

A TLA+ specification, `verify/formal/clickhouse-commit/ClickhouseCommit.tla`, checked with TLC. The question is whether statements of several writers can happen in a bad order, which is what a model checker over a small model of the design answers, and TLA+ with TLC is the usual tool for that. `verify/formal/tlc.mjs` runs it: it uses `java` from the `PATH` when there is one, and otherwise downloads a Temurin JRE, and it downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. Nothing has to be installed by hand. `model.json` next to the spec lists the invariants, the six configurations and the broken variants. The spec extends only `Naturals`, because `/statechart` cannot read a spec that extends `Sequences` or `FiniteSets`.

## Properties and harms

1. **NoUncommittedRowInTarget**
   - _Property:_ every row in the target table belongs to a commit whose marker is part of the committed chain.
   - _Harm if broken:_ a reader sees rows of a run that crashed, lost a conflict or never recorded its commit, and no later run can remove them.
2. **NoDuplicateRow**
   - _Property:_ no row appears twice in the target.
   - _Harm if broken:_ a redone apply (a retry, or a second claim that finds the stage still there) loads rows twice, and append and `replace` tables have no key to collapse them.
3. **SuccessImpliesCommitted**
   - _Property:_ a writer that reports success has a marker in the committed chain.
   - _Harm if broken:_ the app moves its cursor past rows that are not stored.
4. **ConflictImpliesNotCommitted**
   - _Property:_ a writer that reports a definite conflict (code 57 on its marker `CREATE TABLE`) is not in the committed chain.
   - _Harm if broken:_ the app reruns a commit that already counted.
5. **QuiescentTargetEqualsChain**
   - _Property:_ once every writer has finished or died and no delayed marker request is pending, one more claim makes the target equal the fold of the committed chain (append adds a commit's rows, `replace` swaps them in). It covers the append and `replace` runs. A key's rows are covered by property 6, because a real `ReplacingMergeTree` may merge a superseded row away.
   - _Harm if broken:_ a recorded commit has no rows, or a stage was applied twice, and the state says data was loaded that the table does not hold.
6. **QuiescentKeyEqualsChain**
   - _Property:_ in the same quiet world, the key that `upsert` and `delete` runs write is visible exactly when the newest committed run of those two kinds is an `upsert`. The model picks the row with the highest commit version among the rows in the target and hides the key when that row is a tombstone, which is what `FINAL` returns.
   - _Harm if broken:_ a deleted key stays visible, or a key that was written again after its delete disappears, although the state says the run committed.

TLC also checks that no state is stuck (deadlock).

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs clickhouse-commit
node verify/formal/tlc.mjs clickhouse-commit --verify-variants
```

The first prints `PASS [baseline] configs=8 states=3177982` and exits `0`. The second also runs eleven broken variants, and each must fail on the invariant it names. Measured on a machine with 11 cores under a load average near 28: about 75 s for the first and about 3.5 min for the second. On an idle machine expect about half of that. `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant, and `--list-variants` lists them. A failure prints the invariant, the shortest path as a list of the spec's actions, and the last state.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-append.cfg` is a configuration small enough to draw (one writer appends one row to a new table), and `commit.view.mjs` labels it for a reader.

| Variant                              | Injected break                                                                                                                                  | Caught as                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `skip-verify`                        | `commit` does not list markers again after its CAS, so a writer whose marker landed in a slot that older claims freed goes on to apply          | `NoUncommittedRowInTarget`     |
| `drop-stage-after-ambiguous-cas`     | a commit whose marker `CREATE TABLE` had an ambiguous outcome drops its stage, and the marker lands later                                       | `QuiescentTargetEqualsChain`   |
| `settle-drops-stages-above-latest`   | `settle` drops every listed stage, including the stage of a writer that claimed the same version and has not committed                          | `QuiescentTargetEqualsChain`   |
| `apply-before-cas`                   | rows move into the target before the marker exists (data first, then state)                                                                     | `NoUncommittedRowInTarget`     |
| `copy-instead-of-move`               | apply copies the stage and leaves it, so a second apply duplicates                                                                              | `NoDuplicateRow`               |
| `commit-sweeps-stages-above-own`     | after its commit a writer drops every other listed stage, including the stage of a writer that claimed the version this commit just created     | `QuiescentTargetEqualsChain`   |
| `verify-conflict-is-definite`        | the `StateConflict` raised after the verify step is reported as a definite conflict                                                             | `ConflictImpliesNotCommitted`  |
| `ambiguous-reported-as-success`      | an ambiguous marker write is reported as success                                                                                                | `SuccessImpliesCommitted`      |
| `rollback-drops-stage-after-record`  | when apply runs out of retries (`CommitNotApplied`), rollback drops the recorded commit's stage                                                 | `QuiescentTargetEqualsChain`   |
| `tombstone-not-staged`               | a `delete` run records its commit but writes no tombstone into its stage, so the deleted key stays visible                                      | `QuiescentKeyEqualsChain`      |
| `tombstone-written-to-target`        | a `delete` run writes its tombstone straight into the target before its marker exists, so a delete that loses or never records its commit shows | `NoUncommittedRowInTarget`     |

A variant passes the proof when the invariant it names is the one TLC reports. If a variant expected to fail passes, that is a finding about the protocol or the model. Report it. Never tune the model until it fails.

## Code-to-model mapping

One action is one ClickHouse statement. A statement's reads and writes happen atomically, and every interleaving of statements of different writers is explored. A statement whose outcome the state decides (the stage is gone, the marker name is taken) is one action with both outcomes. A fault is an action of its own. Line numbers are for `packages/clickhouse/src/protocol.ts` unless another file is named. A run is numbered `10 * writer + round`, so run `21` is the first run of writer 2, and its stage and its row carry that number.

| Action in `ClickhouseCommit.tla`                                             | Code                                          | What it models                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Claim`                                                                      | `:338-350`, `settle :151-178`, `listObjects`  | One `system.tables` query. The writer keeps that snapshot: the newest marker's `pending`, the listed stages at or below the newest version, the listed older markers. With no marker it returns version 0 and cleans nothing. A listed pending stage starts the apply (`:161-164`). |
| `DropListedStage`                                                            | `settle :166-170`                             | `DROP TABLE IF EXISTS` of one listed stage at or below the newest marker, one statement each, in any order. The stage of a writer that claimed the newest version has version `latest + 1` and survives.                                                                         |
| `DropOlderMarker`                                                            | `settle :171-175`                             | `DROP TABLE IF EXISTS` of one listed marker below the newest one, after every stage drop.                                                                                                                                                                                        |
| `CreateStage`                                                                | `stageFor :184-219`                           | `createTable` at version 0, `createLike` the target otherwise. `createLike` fails when the target is absent, and the run fails with nothing to roll back.                                                                                                                         |
| `TruncateStage`, `InsertRow`                                                 | `truncate :352-357`, `write :231-238`, `remove :240-256`         | Touch only the stage. A stage dropped by someone else makes the statement fail, and `rollback` drops the stage. A run inserts one row. A `delete` run inserts one tombstone row (`remove`, `insertTombstones`), which the model treats as a row of the stage like any other: the version column and the deleted flag are what make the target hide the key, and the model's `KeyedLive` stands for that rule.                                                                                                                                            |
| `DropOwnStage`                                                               | `rollback :366-374`                           | `rollback` before the commit started drops the stage with `dropQuietly`, then the run reports failure.                                                                                                                                                                           |
| `CreateMarker`                                                               | `commit :292-304`, `stage.ts`, `marker.ts`    | Succeeds when the name is free. A taken name is code 57, a definite loss: drop the stage (`abandon`, `:269-276`), report `conflict`. A marker that lands below the newest marker (an older slot that claims freed) is real only when its version is the newest, so it is never part of the chain. |
| `AmbiguousMarkerLandsNow`, `AmbiguousMarkerLandsLater`, `AmbiguousMarkerNeverLands` | `commit :292-304` (any error but 57) | The request may land before the error, after other writers' statements, or never. The writer keeps its stage and reports an error. `rollback` after `commit` started is a no-op (`:265`, `:371-373`), so nothing else drops the stage.                                                |
| `LimboLands`, `LimboNeverLands`                                              | a request the client already sent             | A delayed ambiguous marker request, resolved by the server at any time between other statements.                                                                                                                                                                                 |
| `Verify`                                                                     | `commit :306-312`                             | One `system.tables` query after the CAS. A marker newer than this writer's own means a later run built on its commit or the writer wrote into a freed slot: it drops its stage (`DropOwnStageThen`) and reports `StateConflict`, which the model calls `superseded`. Otherwise it keeps the stages at or below its version as the ones to sweep. |
| `CreateTarget`                                                               | `apply :117`                                  | `CREATE TABLE IF NOT EXISTS target AS stage`. A missing stage is an error. The two `LIST_COLUMNS` queries and `ADD COLUMN IF NOT EXISTS` (`:119-129`) are not modeled: the model has one column set, and a stage that vanished makes the move fail the same way.              |
| `MoveStage`, `MoveStageFails`                                                | `apply :131-135`, `stage.ts`                  | `MOVE PARTITION` appends the stage's rows to the target and empties the stage. `REPLACE PARTITION` swaps them in and keeps the stage. Both fail when the stage is missing. `MoveStageFails` makes either statement fail without effect.                                           |
| `CheckPending`                                                               | `stillPending :100-110`, `apply :136-143`      | After an error: the stage exists and either replaces or still has rows. Open means retry (bounded), closed means done. Out of retries, a claim ends its run, and a commit ends with `CommitNotApplied` (`:315-325`): the commit stays recorded, the stage stays, and the next claim finishes it. The two queries are one action: a stage that vanishes between them makes the second query fail, which only costs one more retry that then finds the stage gone. |
| `DropAppliedStage`, `DropAppliedStageFails`                                  | `settle :163`, `commit :326`                  | `DROP TABLE IF EXISTS` of the applied stage. A commit drops it with `dropQuietly`: a fault makes the drop fail without effect, the stage stays (empty after `MOVE`, full after `REPLACE`, which the next claim applies again), and the commit goes on to its sweep and success. |
| `SweepStage`                                                                 | `commit :329-334`                             | After its own stage is applied and dropped, the commit drops every other stage it listed in its verify step at or below its own version, one statement each. None of them can commit any more. A stage above its version belongs to a run that claimed this commit and survives. |
| `ReportsSuccess`                                                             | the return of `commit`                        | The run reports success after its last statement.                                                                                                                                                                                                                                 |
| `DropOwnStageThen`                                                           | `abandon :269-276`, `commit :306-312`         | The statement that drops the writer's own stage before it reports `conflict` or `superseded`.                                                                                                                                                                                     |
| `Crash`                                                                      | `SIGKILL`                                     | The writer vanishes before any statement. No `rollback` runs.                                                                                                                                                                                                                     |

The quiescent check is `Healed`: a fresh claim in a quiet world that applies the newest marker's pending stage when it still exists. It is the proof obligation for "one more claim finishes everything".

## Bounds and assumptions

**Verified bound.** Eight configurations of three writers, one table, one writing twice (`append,append`, `replace,append`, `append,noop`, `upsert,delete` or `delete,upsert`) and the others once, with `append` and `replace` (truncate, then insert) workloads, a commit with no stage (`noop`), and `upsert` and `delete` runs that write one shared key. A `delete` run stages one tombstone row. Each configuration allows one kind of fault budget, once per run: one writer crash, one ambiguous marker write (lands now, later or never), one failed `MOVE`/`REPLACE`, retried once or not at all, or one failed drop of a commit's applied stage. One configuration allows a crash and an ambiguous write together. The configurations are listed in the order that lets a broken variant fail early, and `model.json` names each:

| Configuration                                                              | States  |
| -------------------------------------------------------------------------- | ------- |
| w1 append; w2 replace; w3 append; a move may fail and is not retried       | 52954   |
| w1 append,noop; w2 replace; w3 append; a commit may be ambiguous and a writer may crash | 409593  |
| w1 replace,append; w2 append; w3 replace; a commit's stage drop may fail after apply | 282109  |
| w1 append,append; w2 replace; w3 append; a writer may crash                | 268837  |
| w1 replace,append; w2 append; w3 replace; a commit may be ambiguous        | 467455  |
| w1 append; w2 replace; w3 append; a move may fail and is retried           | 85400   |
| w1 upsert,delete; w2 delete; w3 upsert; a commit may be ambiguous and a writer may crash | 788722  |
| w1 delete,upsert; w2 upsert; w3 delete; a move may fail and is retried, and a commit's stage drop may fail | 822912  |

The former Node checker counted 1620797 states in the first six configurations, which the TLA+ model counts as 1566348. The TLA+ encoding keeps only the outcomes an invariant reads (`success`, `conflict`, `superseded`), so runs that ended in `failed` or `ambiguous` count as one state. Drops of several stages or markers happen in any order in the model. The code drops them in the order of `system.tables`, which ClickHouse does not specify, so the model checks more orders than the code has.

**Assumptions and what is NOT covered:**

- **Statement atomicity.** `MOVE PARTITION` and `REPLACE PARTITION` apply all rows or none. A server crash in the middle of one is outside the model (it is also outside the design, see `docs/architecture.md`).
- **One node.** DDL is atomic and immediately visible to every session. A `Replicated` database or ClickHouse Cloud is untested.
- **Retries are scaled down.** `protocol.ts` retries a failed apply 8 times (`APPLY_RETRIES`). The model retries 0 or 1 times, because the property (a retried apply is idempotent, an exhausted one leaves the commit recorded) does not depend on the count. Only `MOVE` and `REPLACE` fail; a failed `CREATE TABLE IF NOT EXISTS` takes the same retry path.
- **Unique names.** Stage names carry a random transaction id and never collide.
- **One row per run.** A run inserts one row, so a stage holds either its row or nothing. The write path (`insertRows`, `encodeRows`) is covered by the unit tests.
- **One key, one op per run.** A `delete` run stages one tombstone and an `upsert` run one live row, both for the same key. The order of several upserts and deletes inside one stage (the last operation per key wins) is not modeled: it rests on `ReplacingMergeTree` keeping the highest version and, on a tie, the row inserted last (ClickHouse documents both), and the shared contract property `leaves exactly the rows a fold of live and deleted records with the last operation per key winning` checks it against a real server for every generated sequence.
- **Visibility is the engine's rule.** The model hides the key when the row with the highest commit version in the target is a tombstone. Real merges may drop superseded rows and keep tombstones forever (ClickHouse 25.8 gates their removal behind `allow_experimental_replacing_merge_with_cleanup`), and a reader without `FINAL` sees them. Neither changes what `FINAL` returns.
- **Tables from before deletes.** A merge table without `_datatap_version` and `_datatap_deleted` cannot hold a tombstone. `remove` refuses it with `DeleteNeedsVersionedTable` before any statement, so the model has no action for it. `legacy.test.ts` covers it.
- **The sweep is checked for safety only.** No invariant asks that doomed stages are gone, so removing the sweep after a commit still passes the baseline; `commit-sweeps-stages-above-own` shows only that it never drops a live stage. A failed sweep drop (`dropQuietly`) is not modeled either: it leaves the stage as a crash would, for the next claim to drop. The `crash-open-stage` journey and `lifecycle.test.ts` check that the stages go.
- **One table per transaction.** A transaction claims one table, once, as the code enforces.
- **Schema.** One column set. `ADD COLUMN`, type widening and the row encoding are covered by `evolution.property.test.ts`, `values.property.test.ts` and the `verify` journeys.
- **Unbounded writers and rounds.** Three writers and four rounds in total. The collected-slot case in `skip-verify` needs a claim that sees version 2 and drops marker 1, which is why one writer runs twice.

**Known limit the baseline reaches.** A writer that stalls between its marker and its verify step, while another claim applies its commit and a third run commits the next version, reports `StateConflict` although its commit counted. The state and the rows stay consistent (the cursor moved with the commit), but the message is wrong. TLC passes the baseline, so it does not print this. `limit.cfg` adds the invariant `NoSupersededReportOfCommit`, and TLC prints the shortest path to it, 14 steps:

```sh
eval "$(node verify/formal/tlc.mjs --env)"
cd verify/formal/clickhouse-commit
"$JAVA" -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -config limit.cfg -metadir "$(mktemp -d)" -workers 1 -noGenerateSpecTE ClickhouseCommit.tla
```

`verify-conflict-is-definite` shows what the invariant `ConflictImpliesNotCommitted` guards: only code 57 is definite.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/clickhouse-commit .agents/skills/clickhouse-commit-protocol/SKILL.md)" -- \
     packages/clickhouse/src/protocol.ts \
     packages/clickhouse/src/names.ts \
     packages/clickhouse/src/marker.ts \
     packages/clickhouse/src/stage.ts \
     packages/clickhouse/src/insert.ts \
     packages/core/src/schema/reserved.ts \
     packages/clickhouse/src/statements.ts
   ```
2. If you changed a statement, its order, an error branch, the retry loop, `settle` or `rollback`, change the actions in `verify/formal/clickhouse-commit/ClickhouseCommit.tla` to match. Keep one action for one statement. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`. If the change removes the code a variant breaks, replace the variant with one that breaks the new code. The model models the code, not the design.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the real lines in the mapping.
   - If every step can happen against a real server, it is a protocol bug. Add a test in `packages/clickhouse/src/interleaving.property.test.ts` or `lifecycle.test.ts`, reproduce it with a `verify` journey when a process kill or a held statement can reach it (`hold-moves`), and fix `protocol.ts`. Never weaken an invariant to make a real bug pass.
   - If a step is impossible in the real code, tighten that action's guard in the model and note the line of code that forbids it.
5. Add a variant when you add a protection. Each guard in `protocol.ts` earns a broken variant that removes it:
   1. Add an entry to `variants` in `model.json` with a one-line `description` and the `expected` invariant you predict.
   2. Branch on `Is("<name>")` in the one place the guard lives.
   3. Run `--variant <name>`. If it passes, the guard protects nothing the configurations reach: report that, or add a configuration or a fault that reaches it. Do not edit the invariant.
6. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/clickhouse-commit/` or this file, `git log -1 --format=%H -- verify/formal/clickhouse-commit .agents/skills/clickhouse-commit-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/clickhouse/src/protocol.ts`: `listObjects`, `stillPending`, `apply`, `settle`, `columnsOf`, `transaction` (`stageFor`, `applyChange`, `write`, `remove`, `commit`, `claim`, `truncate`, `writeState`, `rollback`).
  - `packages/clickhouse/src/names.ts`: `markerName`, `stageName`, `parseObjectName`, `listPrefixes` (the version in a name).
  - `packages/clickhouse/src/marker.ts`: `createMarker`, the `pending` field.
  - `packages/clickhouse/src/stage.ts`: `movePartition`, `replacePartition`, `dropTable`, `truncateTable`.
  - `packages/clickhouse/src/insert.ts`: `insertRows`, `insertTombstones`, `keyColumns` (what a stage row and a tombstone row hold).
  - `packages/core/src/schema/reserved.ts`: `VERSION_COLUMN`, `DELETED_COLUMN`, which `evolveTable` refuses as user columns.
  - `packages/clickhouse/src/statements.ts`: `createTable` (the engine parameters that make `FINAL` hide a deleted key).
