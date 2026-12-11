---
name: engine-load-protocol
description: Formally verify the engine's loop of transactions for one resource (claim and ownership check, checkpoint, resume, complete, taken-over, deadline, cancel, and the cursor with its boundary keys and high-water mark) in packages/core/src/engine/load.ts, packages/core/src/engine/client.ts and packages/core/src/engine/incremental.ts with a TLA+ model checked by TLC. Use whenever changing loadResource, loadTransaction, claimTable, sameProgress, checkpoint, carryAfter or loadInTransactions in packages/core/src/engine/load.ts, makeCursorTracker or startingBoundary in packages/core/src/engine/incremental.ts, or the transaction, commit and rollback path in packages/core/src/engine/client.ts, or when investigating duplicate rows, missing rows, a stale progress in a state row, two overlapping runs of one table, or a run outcome that disagrees with the destination.
---

# Engine load protocol verification

`loadResource` loads one resource as a loop of destination transactions over one pulled stream. Each transaction claims the table, checks that the stored `progress` is the one this run expects, writes rows, and commits them together with the state row. Runs of one table can overlap, fail, be cancelled or run out of time between any two of those steps. Property tests sample such schedules. This check explores every interleaving of up to three runs.

## Tool choice

A TLA+ specification, `verify/formal/engine-load/EngineLoad.tla`, checked with TLC. The question is whether steps can happen in a bad order, which is what a model checker over a small model of the design answers, and TLA+ with TLC is the usual tool for that. `verify/formal/tlc.mjs` runs it: it uses `java` from the `PATH` when there is one, and otherwise downloads a Temurin JRE, and it downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. Nothing has to be installed by hand. `model.json` next to the spec lists the invariants, the configurations and the broken variants.

## Properties and harms

The source stream is a list of segments, each one record with a cursor value, with a position after each segment but the last. The model stores how many times each segment's record is in the table, next to the state row: the `cursor` (its value and the keys of the records that have that value) and the `progress` (load ID, position and high-water mark).

1. **NoRowMissing**
   - _Property:_ Every record that the state row covers is in the table: a record below the cursor value, a record with the cursor value and a key in the cursor's boundary, or a record at or before `progress.position`.
   - _Harm if broken:_ A resumed or later run skips records, and the table silently misses data.
2. **NoRowLoadedTwice**
   - _Property:_ Without `restart`, no segment is in the table more than once.
   - _Harm if broken:_ Two runs load the same stretch of the stream, and an `append` table holds duplicate rows.
3. **TakeoverOnlyByOthers**
   - _Property:_ A run ends as taken over only when another run committed to the table since this run last read its state.
   - _Harm if broken:_ A run that is alone on its table stops as `partial` at its own checkpoint and never finishes.
4. **OutcomeMatchesStore**
   - _Property:_ The rows a run reports are the rows its committed transactions wrote. A commit that lands while the destination reports a failure is the one exception: the run cannot know, so it reports the transaction as failed, and the other four rules must still hold.
   - _Harm if broken:_ `RunError.resources` or `LoadResult` tells the caller that a transaction rolled back when its rows are in the destination.
5. **LockReleased**
   - _Property:_ Only a run inside an open transaction holds the table lock.
   - _Harm if broken:_ A finished or failed run blocks every later run of the table.

TLC also checks that no state is stuck (deadlock).

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs engine-load
node verify/formal/tlc.mjs engine-load --verify-variants
```

The first prints `PASS [baseline] configs=7 states=1182519` and exits `0`, in about 10 s. The second also runs ten broken variants, and each must fail on the invariant it names (about 22 s). Add `--deep` to also check four overlapping runs over two segments (`configs=8 states=3074777`, about 20 s). Times are for a machine with 11 cores: the baseline uses all of them. `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant, and `--list-variants` lists them. A failure prints the invariant, the shortest path as a list of the spec's actions, and the last state.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-2.cfg` is a configuration small enough to draw (two runs, two segments, the second run never fails), and `run.view.mjs`, `table.view.mjs` and `overlap.view.mjs` label it for a reader: one run's lifecycle, the table's state, and both runs side by side.

| Variant                         | Injected break                                                        | Caught as              |
| ------------------------------- | --------------------------------------------------------------------- | ---------------------- |
| `skip-ownership-check`          | `claimTable` does not compare the stored `progress`                   | `NoRowLoadedTwice`     |
| `compare-load-id-only`          | `sameProgress` ignores `position`                                     | `NoRowLoadedTwice`     |
| `continue-after-takeover`       | `loadInTransactions` opens another transaction after `TableTakenOver` | `NoRowLoadedTwice`     |
| `state-in-separate-transaction` | Rows commit first, `writeState` commits in a second transaction       | `NoRowLoadedTwice`     |
| `drop-rest-of-chunk`            | `checkpoint` does not `items.unread` the items after the position     | `NoRowMissing`         |
| `stale-carry-progress`          | `carryAfter` keeps the hint's `progress` after this run's checkpoint  | `TakeoverOnlyByOthers` |
| `race-commit-with-cancel`       | `transaction` races the commit against the signal                     | `OutcomeMatchesStore`  |
| `ignore-boundary-keys`          | The cursor tracker does not skip a record with the cursor value and a key in the boundary | `NoRowLoadedTwice` |
| `cursor-is-last-value`          | The cursor tracker stores the last record's value instead of the highest | `NoRowLoadedTwice`     |
| `resume-forgets-high`           | A resumed run starts its high-water mark at the stored cursor, not at `progress.high` | `NoRowLoadedTwice` |

## Code-to-model mapping

| Action in `EngineLoad.tla`       | Code                                    | What it models                                                                                                                                                    |
| -------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ReadState`                      | `load.ts:150-158`                       | The unlocked read. A `normal` run resumes at `hint.progress.position`. Every other run pulls the stream from its start. All expect `hint.progress`. |
| `ClaimTable`                     | `load.ts:170-191`, `client.ts:103-106`, `incremental.ts:160-177`  | `transaction.claim` takes the table lock and reads the state row again, in one step. The first claim builds the cursor tracker: it filters with the cursor stored then (`start`), and its high-water mark starts at `progress.high` for a resumed run, or at that cursor. |
| `TakenOver`                      | `load.ts:68-69`, `:173-175`, `:339-345` | `sameProgress` is false, the transaction rolls back, and the resource ends `partial` with the rows it already committed.                                          |
| `WriteBatch`                     | `load.ts:196-235`, `incremental.ts:189-233` | `admit` skips a record below the starting cursor value, or with that value and a key in its boundary. A kept record raises the high-water mark, or joins its keys. `flush` writes the kept record into the open transaction. |
| `Checkpoint`                     | `load.ts:247-266`, `:300-308`           | At a position, the engine may checkpoint (after `batchSize` records, or past the deadline). The model takes both branches at every position. The state keeps the old cursor and stores the high-water mark in `progress.high`. |
| `StreamEnds`                     | `load.ts:268-283`, `incremental.ts:238-241` | The completing state write: the high-water mark becomes the cursor, and there is no `progress`.                                                                 |
| `Commit`                         | `client.ts:126-141`                     | The rows and the state row become visible in one step, and the lock is released. The commit is not raced against the signal.                                      |
| `CommitLandsButReportsFailure`   | `client.ts:126-150`                     | The destination commits the rows and the state row, and reports a failure. The engine counts the transaction as failed. The stored state is what the next run reads. |
| `Fails`                          | `client.ts:142-150`, `load.ts:359-361`  | A failed call, a fired signal, a failed commit or a killed process: the open transaction is discarded, the lock is released, and earlier checkpoints stay.        |
| `NextTransaction`                | `load.ts:57-62`, `:347`                 | `carryAfter` makes the checkpoint this run wrote the `progress` it expects at the next claim.                                                                     |
| `OutOfTime`                      | `load.ts:363-365`                       | After a checkpoint commit, the run stops when `pastDeadline`.                                                                                                     |

## Bounds and assumptions

- Two or three runs of one table, a stream of 3 segments with a position after the first and the second, seven configurations. Four have distinct cursor values in stream order: two `normal` runs, three `normal` runs, a `fullRefresh` run between two `normal` runs, and a `restart` run between two `normal` runs. Three more have three runs over other cursor values: the last two records share a value, the stream is not sorted by the cursor (values 2, 1, 2), and that same stream with a `restart` run. `NoRowLoadedTwice` is not checked with `restart`, which loads committed rows again by design. `--deep` adds four `normal` runs over two segments.
- The destination's transaction is atomic and isolated, and `claim` holds the table lock until `commit` or `rollback`. The `sql-transaction-protocol` and `filesystem-commit-protocol` skills check that for the first-party destinations.
- Each run has its own load ID, a position names the same point of the stream in every run, and the source is static: no record appears, changes or disappears between runs. A record that arrives later with the stored cursor value is outside the model.
- Not covered: how two cursor values compare (`compare` in `incremental.ts`, covered by the `incremental.order` property tests), `cursor.start`, `write: "merge"` key handling, more than one resource per run, and five or more runs. Schema evolution (`evolveTable`) is a function from a table and a batch to a list of changes, with no steps to interleave, so property tests fit it and a model does not.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff 40ec5490fbd75d8e49803379b7bbe4f6676c0ff1 -- \
     packages/core/src/engine/load.ts \
     packages/core/src/engine/client.ts \
     packages/core/src/engine/incremental.ts
   ```
2. If you changed what a step in the mapping does, when the state row is written, what `sameProgress` compares, or what happens after each way a transaction ends, change the actions in `verify/formal/engine-load/EngineLoad.tla` to match. Keep one action for one indivisible step of the code. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`. If the change removes the code a variant breaks, replace the variant with one that breaks the new code.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the real lines in the mapping.
   - If every step can happen, it is a bug in the code. Reproduce it as a test in `packages/core/src/engine/load.ownership.property.test.ts`, `load.resume.property.test.ts` or `load.state.property.test.ts`, then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, the model is too loose. Tighten that step's guard and name the line that forbids it.
5. Move the sync commit below forward only after you confirmed that the model describes the covered files at the new commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** `40ec5490fbd75d8e49803379b7bbe4f6676c0ff1`
- **Covered files and functions:**
  - `packages/core/src/engine/load.ts`: `sameProgress` (`:68-69`), the hint and `resumed` (`:150-158`), `loadTransaction` (`:160-311`) with `claimTable`, `flush`, `writeState` and `checkpoint`, `loadInTransactions` (`:321-367`), `carryAfter` (`:57-62`).
  - `packages/core/src/engine/client.ts`: `transaction` (`:121-152`).
  - `packages/core/src/engine/incremental.ts`: `startingBoundary` and `makeCursorTracker` (`:144-243`), as far as which records `admit` skips and how the high-water mark moves.
- **Replayed against the code at the sync commit:** replacing the `sameProgress` check in `claimTable` with `false` fails `load.ownership.property.test.ts`, as `skip-ownership-check` predicts. Removing `boundaryOf(cursor, resumed?.high) ??` from `makeCursorTracker` fails `datatap.checkpoint.property.test.ts` and `load.deadline.property.test.ts`, as `resume-forgets-high` predicts.
