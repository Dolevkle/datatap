---
name: clickhouse-commit-protocol
description: Formally verify the ClickHouse destination commit protocol in packages/clickhouse/src/protocol.ts (compare-and-set marker tables, per-run stage tables, claim-time settle, idempotent apply, ambiguous marker writes, rollback) with a deterministic explicit-state BFS model checker. Use whenever changing packages/clickhouse/src/protocol.ts, names.ts, marker.ts, stage.ts or the statements and failure kinds that protocol.ts depends on (CommitNotApplied, StateConflict, code 57 handling), or when investigating a lost or duplicated ClickHouse row, a leftover stage table, a recorded commit whose rows never appear, or two overlapping runs of one table.
---

# ClickHouse Commit Protocol Verification

`packages/clickhouse` loads into a database with no transactions, no upsert and no locks. A run stages its rows in a table of its own, records the commit by creating a marker table `_datatap_state__<table>__v<n+1>` (a `CREATE TABLE` without `IF NOT EXISTS` fails with code 57 when the name exists, so it is an atomic create-if-absent), and then moves the stage into the target with one `MOVE PARTITION` or `REPLACE PARTITION` statement. The next claim of the table finishes any move that a dead run left behind. Unit and property tests cover single traces and sampled interleavings against a real server; this skill checks every reachable interleaving of whole statements in a bounded model of the protocol.

## Tool choice

A zero-dependency deterministic explicit-state BFS model checker in Node.js: [`verify/formal/clickhouse-commit.mjs`](../../../verify/formal/clickhouse-commit.mjs). It has named invariants, a `baseline` variant that must pass, broken variants that must each fail on the invariant they name, shortest counterexample traces, and exit codes `0` (all as expected), `1` (a mismatch) and `2` (unknown variant). It predates the move of the other four models to TLA+ checked by TLC (`verify/formal/tlc.mjs`), and is still plain Node.

## Properties and harms

Every reachable state is checked against five invariants:

1. **NoUncommittedRowInTarget**
   - *Property:* every row in the target table belongs to a commit whose marker is part of the committed chain.
   - *Harm if broken:* a reader sees rows of a run that crashed, lost a conflict or never recorded its commit, and no later run can remove them.
2. **NoDuplicateRow**
   - *Property:* no row appears twice in the target.
   - *Harm if broken:* a redone apply (a retry, or a second claim that finds the stage still there) loads rows twice, and append and `replace` tables have no key to collapse them.
3. **SuccessImpliesCommitted**
   - *Property:* a writer that reports success has a marker in the committed chain.
   - *Harm if broken:* the app moves its cursor past rows that are not stored.
4. **ConflictImpliesNotCommitted**
   - *Property:* a writer that reports a definite conflict (code 57 on its marker `CREATE TABLE`) is not in the committed chain.
   - *Harm if broken:* the app reruns a commit that already counted.
5. **QuiescentTargetEqualsChain**
   - *Property:* once every writer has finished or died and no delayed marker request is pending, one more claim makes the target equal the fold of the committed chain (append adds a commit's rows, `replace` swaps them in).
   - *Harm if broken:* a recorded commit has no rows, or a stage was applied twice, and the state says data was loaded that the table does not hold.

## Run the check

From the repository root:

```sh
node verify/formal/clickhouse-commit.mjs
node verify/formal/clickhouse-commit.mjs --verify-variants
```

The first prints `PASS [baseline] configs=6 states=1620797 transitions=5398170` (about 55 seconds) and exits `0`. `vp run verify:formal` runs the second next to the four TLC models. It runs `baseline` (must pass) and nine broken variants (each must fail on the invariant it names, with a shortest counterexample):

| Variant | Injected break | Predicted violation |
| --- | --- | --- |
| `skip-verify` | `commit` does not list markers again after its CAS, so a writer whose marker landed in a slot that older claims freed goes on to apply | `NoUncommittedRowInTarget` |
| `drop-stage-after-ambiguous-cas` | a commit whose marker `CREATE TABLE` had an ambiguous outcome drops its stage, and the marker lands later | `QuiescentTargetEqualsChain` |
| `settle-drops-stages-above-latest` | `settle` drops every listed stage, including the stage of a writer that claimed the same version and has not committed | `QuiescentTargetEqualsChain` |
| `apply-before-cas` | rows move into the target before the marker exists (data first, then state) | `NoUncommittedRowInTarget` |
| `copy-instead-of-move` | apply copies the stage and leaves it, so a second apply duplicates | `NoDuplicateRow` |
| `verify-conflict-is-definite` | the `StateConflict` raised after the verify step is reported as a definite conflict | `ConflictImpliesNotCommitted` |
| `ambiguous-reported-as-success` | an ambiguous marker write is reported as success | `SuccessImpliesCommitted` |
| `commit-sweeps-stages-above-own` | after its commit a writer drops every other listed stage, including the stage of a writer that claimed the version this commit just created | `QuiescentTargetEqualsChain` |
| `rollback-drops-stage-after-record` | when apply runs out of retries (`CommitNotApplied`), rollback drops the recorded commit's stage | `QuiescentTargetEqualsChain` |

A variant passes the proof when the invariant it names is among the ones violated at its first counterexample. If a variant expected to fail passes, that is a finding about the protocol or the model. Report it. Never tune the model until it fails.

```sh
node verify/formal/clickhouse-commit.mjs --variant <name>
node verify/formal/clickhouse-commit.mjs --list-variants
```

## Code-to-model mapping

One transition is one ClickHouse statement. A statement's reads and writes happen atomically, and every interleaving of statements of different writers is explored.

| Model step | Code | What it models |
| --- | --- | --- |
| `claim: list markers and stages` | `protocol.ts` `listObjects`, `settle` | One `system.tables` query. The writer keeps that snapshot: the newest marker's `pending`, the listed stages, the listed markers. With no marker it returns version 0 and cleans nothing. |
| `settle: dropStage`, `dropMarker` | `settle` | After the apply, `DROP TABLE IF EXISTS` for every listed stage at or below the newest marker, then every listed marker below it, one statement each. The stage of a writer that claimed the newest version has version `latest + 1` and survives. |
| `CREATE TABLE stage` | `stageFor` | `createTable` at version 0, `createLike` the target otherwise. `createLike` fails when the target is absent, and the run fails with nothing to roll back. |
| `TRUNCATE TABLE stage`, `INSERT INTO stage` | `truncate`, `write` | Touch only the stage. A stage dropped by someone else makes the statement fail, and `rollback` drops the stage. |
| `CAS: CREATE TABLE marker v<n+1>` | `commit` | Succeeds when the name is free. A taken name is code 57, a definite loss: drop the stage, report `conflict`. A marker that lands below the newest marker (an older slot that claims freed) is real only when its version is the newest, so it is never part of the chain. |
| `CAS ... ambiguous, lands now / lands later / never lands` | `commit` (any error but 57) | The request may land before the error, after other writers' statements, or never. The writer keeps its stage and reports an error. `rollback` after `commit` started is a no-op, so nothing else drops the stage. |
| `verify: list markers` | `commit` after the CAS | A marker newer than this writer's own means a later run built on its commit or the writer wrote into a freed slot. It drops its stage and reports `StateConflict`, which the model calls `superseded`. |
| `apply: CREATE TABLE IF NOT EXISTS target AS stage` | `apply` | Creates an empty target. A missing stage is an error. The two `LIST_COLUMNS` queries and `ADD COLUMN IF NOT EXISTS` are not modeled: the model has one column set, and a stage that vanished makes the move fail the same way. |
| `apply: MOVE PARTITION` / `REPLACE PARTITION` | `movePartition`, `replacePartition` | `MOVE` appends the stage's rows to the target and empties the stage. `REPLACE` swaps them in and keeps the stage. Both fail when the stage is missing. A fault makes either statement fail without effect. |
| `apply: is the stage still pending?` | `stillPending` | After an error: the stage exists and either replaces or still has rows. Open means retry (bounded), closed means done. The two queries are one transition: a stage that vanishes between them makes the second query fail, which only costs one more retry that then finds the stage gone. |
| `DROP TABLE <stage>` after apply | `settle`, `commit` | `DROP TABLE IF EXISTS` of the applied stage. In a commit, exhausting the retries is `CommitNotApplied`: the commit is recorded, the stage stays, and the next claim finishes it. A commit drops its applied stage with `dropQuietly`: a fault makes the drop fail without effect, the stage stays (empty after `MOVE`, full after `REPLACE`, which the next claim applies again), and the commit goes on to its sweep and success. |
| `DROP TABLE <other stage>` before `reports success` | `commit` | After its own stage is applied and dropped, the commit drops every other stage it listed in its verify step at or below its own version, one statement each. None of them can commit any more. A stage above its version belongs to a run that claimed this commit and survives. |
| `crashes before <pc>` | `SIGKILL` | The writer vanishes before any statement. No `rollback` runs. |
| `limbo: ... lands / never lands` | a request the client already sent | A delayed ambiguous marker request, resolved by the server at any time between other statements. |

The final check is `settleOnce`: a fresh claim in a quiet world that applies the newest marker's pending stage when it still exists. It is the proof obligation for "one more claim finishes everything".

## Bounds and assumptions

**Verified bound.** Six configurations of three writers, one table, one writing twice (`append,append`, `replace,append` or `append,noop`) and the others once, with `append` and `replace` (truncate, then insert) workloads and a commit with no stage (`noop`). Each configuration allows one kind of fault budget, once per run: one writer crash, one ambiguous marker write (lands now, later or never), one failed `MOVE`/`REPLACE`, retried once or not at all, or one failed drop of a commit's applied stage. One configuration allows a crash and an ambiguous write together. States are canonical, so equal states reached in different orders count once.

**Assumptions and what is NOT covered:**

- **Statement atomicity.** `MOVE PARTITION` and `REPLACE PARTITION` apply all rows or none. A server crash in the middle of one is outside the model (it is also outside the design, see `docs/architecture.md`).
- **One node.** DDL is atomic and immediately visible to every session. A `Replicated` database or ClickHouse Cloud is untested.
- **Retries are scaled down.** `protocol.ts` retries a failed apply 8 times. The model retries 0 or 1 times, because the property (a retried apply is idempotent, an exhausted one leaves the commit recorded) does not depend on the count. Only `MOVE` and `REPLACE` fail; a failed `CREATE TABLE IF NOT EXISTS` takes the same retry path.
- **Unique names.** Stage names carry a random transaction id and never collide.
- **The sweep is checked for safety only.** No invariant asks that doomed stages are gone, so removing the sweep after a commit still passes the baseline; `commit-sweeps-stages-above-own` shows only that it never drops a live stage. A failed sweep drop (`dropQuietly`) is not modeled either: it leaves the stage as a crash would, for the next claim to drop. The `crash-open-stage` journey and `lifecycle.test.ts` check that the stages go.
- **One table per transaction.** A transaction claims one table, once, as the code enforces.
- **Schema.** One column set. `ADD COLUMN`, type widening and the row encoding are covered by `evolution.property.test.ts`, `values.property.test.ts` and the `verify` journeys.
- **Unbounded writers and rounds.** Three writers and four rounds in total. The collected-slot case in `skip-verify` needs a claim that sees version 2 and drops marker 1, which is why one writer runs twice.

**Known limit the baseline reaches.** The checker prints it with a shortest trace: a writer that stalls between its marker and its verify step, while another claim applies its commit and a third run commits the next version, reports `StateConflict` although its commit counted. The state and the rows stay consistent (the cursor moved with the commit), but the message is wrong. `verify-conflict-is-definite` shows what the invariant `ConflictImpliesNotCommitted` guards: only code 57 is definite.

## Workflow when changing covered code

1. **Check whether the change touches covered files:**
   ```sh
   git diff 21b743886d6dc0a5ee7d77bf39c539e060749902 -- \
     packages/clickhouse/src/protocol.ts \
     packages/clickhouse/src/names.ts \
     packages/clickhouse/src/marker.ts \
     packages/clickhouse/src/stage.ts
   ```
2. **Sync the model to the change.** If a statement, its order, an error branch, the retry loop, `settle` or `rollback` changed, change `steps()` in `verify/formal/clickhouse-commit.mjs` so every statement and branch matches the code. The model models the code, not the design.
3. **Run both commands** from [Run the check](#run-the-check). Both must exit `0`.
4. **Tell a real bug from a modeling error.** Walk the shortest counterexample against `protocol.ts`, statement by statement.
   - If every step can happen against a real server, it is a protocol bug. Add a test in `packages/clickhouse/src/interleaving.property.test.ts` or `lifecycle.test.ts`, reproduce it with a `verify` journey when a process kill or a held statement can reach it (`hold-moves`), and fix `protocol.ts`. Never weaken an invariant to make a real bug pass.
   - If a step is impossible in the real code, tighten that transition's guard in the model and note the line of code that forbids it.
5. **Add a variant when you add a protection.** Each guard in `protocol.ts` earns a broken variant that removes it:
   1. Add an entry to `VARIANTS` with a one-line `description` and the `expectedFailure` invariant you predict.
   2. Branch on `variant` in the one place the guard lives (`steps()`, `applyRows`, `land`, `ambiguousEnd`, or the `apply*` helpers).
   3. Run `--variant <name>`. If it passes, the guard protects nothing the configurations reach: report that, or add a configuration or a fault that reaches it. Do not edit the invariant.
6. **Move the sync commit** below forward only after both commands pass.

## Coverage record

- **Sync commit:** `21b743886d6dc0a5ee7d77bf39c539e060749902`
- **Covered files and functions:**
  - `packages/clickhouse/src/protocol.ts`: `listObjects`, `stillPending`, `apply`, `settle`, `transaction` (`stageFor`, `applyChange`, `write`, `commit`, `claim`, `truncate`, `writeState`, `rollback`).
  - `packages/clickhouse/src/names.ts`: `markerName`, `stageName`, `parseObjectName`, `listPrefixes` (the version in a name).
  - `packages/clickhouse/src/marker.ts`: `createMarker`, the `pending` field.
  - `packages/clickhouse/src/stage.ts`: `movePartition`, `replacePartition`, `dropTable`, `truncateTable`.
