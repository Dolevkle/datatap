---
name: mysql-commit-protocol
description: Formally verify the MySQL destination commit protocol in packages/mysql/src/transaction.ts with a TLA+ model checked by TLC: the setup lock, GET_LOCK per table and the wait ended by destroying the connection on interrupt, rows staged in a TEMPORARY table, the idempotent DDL of ensureColumns before START TRANSACTION, the one move transaction (DELETE, INSERT ... SELECT, state, COMMIT), cleanup, rollback, a lost COMMIT reply, SIGKILL and the end of a dropped session. Use whenever changing packages/mysql/src/transaction.ts, statements.ts or connection.ts around claim, acquire, shapeStage, write, ensureColumns, finish, abandon, destroy, destroyed or giveBack, or when investigating rows without state, a lost update, a cancelled run that hangs or keeps a table lock, or a wrong run outcome on MySQL.
---

# MySQL commit protocol verification

`packages/mysql` gives a table commit on MySQL, where every DDL statement commits the open transaction implicitly. So the code keeps DDL out of the one transaction that changes the real table. A run takes a session lock (`GET_LOCK`) on its table, stages every row in a per-session `TEMPORARY` table, and only records truncate, schema changes and the state. At commit, `ensureColumns` runs the idempotent DDL on the real table, and then one transaction runs `DELETE` (for a replace), `INSERT ... SELECT` from the stage, the state write and `COMMIT`. Component tests cover single traces on a real MySQL. This check explores every interleaving of two runs of one table, with SIGKILL at any step, a dropped connection, a lost `COMMIT` reply, a cancelled lock wait and a column that arrives after rows were staged.

## Tool choice

A TLA+ specification, `verify/formal/mysql-commit/MysqlCommit.tla`, checked with TLC through `verify/formal/tlc.mjs`, the same runner as the other protocol models. The question is whether statements of two sessions can happen in a bad order, which a model checker over a small model of the design answers. `model.json` next to the spec lists the invariants, the configuration and the broken variants. Nothing has to be installed by hand: the runner uses `java` from the `PATH` or downloads a JRE, and downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. The spec extends only `Naturals`, because `/statechart` cannot read a spec that extends `Sequences` or `FiniteSets`.

## Properties and harms

1. **RowsAndStateTogether**
   - _Property:_ The rows in the real table are exactly the rows that the committed state rows account for: every change to the real table lands in the same commit as the state row of its run.
   - _Harm if broken:_ A reader sees rows of a run that failed or is still loading, a replace empties the table without its new rows, or the cursor in the state is ahead of or behind the rows.
2. **NoLostUpdate**
   - _Property:_ Every state write that commits replaces the state that its run claimed.
   - _Harm if broken:_ Two overlapping runs both commit, and the cursor progress of one is dropped silently, so its records load again or are skipped.
3. **CancelledWaiterNeverHolds**
   - _Property:_ A run that was cancelled while it waited for a table lock never owns a live session that holds a lock.
   - _Harm if broken:_ The cancelled run's connection gets the lock after the other run releases it. Its `close` restores the app's session settings and hands the connection back to the pool still holding the lock, so the next run waits for a lock nobody uses.
4. **HonestOutcome**
   - _Property:_ A run that reports success committed, and a run that reports a failure did not commit. The one exception is a connection that dropped after `COMMIT` was sent: no client can tell whether it landed, so the run reports a failure either way (the failure is classified `transient`).
   - _Harm if broken:_ The app trusts a commit that never landed, or retries one that did as if it had not.

TLC also checks that no state is stuck (deadlock): a killed or dropped session always ends and gives back its locks.

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs mysql-commit
node verify/formal/tlc.mjs mysql-commit --verify-variants
```

The first prints `PASS [baseline] configs=1 states=94780` and exits `0`, in about 1 s. The second also runs six broken variants, and each must fail on the invariant it names (about 6 s in all on 11 cores, with a warm JRE). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant and prints its shortest path, and `--list-variants` lists them.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-append.cfg` is a configuration small enough to draw (one run appends one row to a table that exists), and `commit.view.mjs` labels it for a reader.

| Variant                   | Injected break                                                                                         | Caught as                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------- |
| `ddl-inside-move`         | `finish` runs `ensureColumns` after `START TRANSACTION` and the `DELETE` of a replace                  | `RowsAndStateTogether`      |
| `no-stage`                | `insert` and `upsert` write the real table at once instead of the temporary stage                      | `RowsAndStateTogether`      |
| `no-table-lock`           | `claim` reads the state without `GET_LOCK` on the table                                                | `NoLostUpdate`              |
| `release-before-commit`   | `finish` releases the table lock after the state write and before `COMMIT`                             | `NoLostUpdate`              |
| `no-destroy-on-interrupt` | `acquire` does not destroy the connection when the lock wait is interrupted                            | `CancelledWaiterNeverHolds` |
| `commit-error-ignored`    | `finish` ignores an error of `COMMIT`, as it ignores errors of the cleanup after it                    | `HonestOutcome`             |

## Code-to-model mapping

Line numbers are for `packages/mysql/src/transaction.ts` unless another file is named. `w[r].pc` names the run's next call. `sess[r]` is the server session of the run's one connection: `alive`, `gone` (the client destroyed or lost the socket, or the process died, but the server has not ended the session yet) or `ended`.

| Action in `MysqlCommit.tla`                          | Code                                                                     | What it models                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Grant`                                              | `statements.ts` `acquireLock`, `:100-101`                                  | The server grants a `GET_LOCK(..., -1)` to a waiting session, live or `gone`: a lock is free, or this session holds it. A `gone` session can still be granted until the server ends it.                                                                         |
| `SetupGranted`, `SetupUnlock`                        | `:110-121`                                                                | `lock(SETUP)` returns, the database and state table are created if missing, `ensuring(unlock(SETUP))` releases. `SetupUnlock` also sends `GET_LOCK` on the table (`claim`, `:254-257`). `connect` takes no signal, so the setup wait is not cancellable.          |
| `Granted`                                            | `:190-206`, `:123-127`                                                   | `GET_LOCK` returns, the phase becomes `claimed`, and `storedState` reads the state row. The engine's `applySchemaChanges` and `truncate` (`:258-260`) only record, so the run's create-table change and its replace flag are set here.                             |
| `Claim`                                              | none (variant `no-table-lock`)                                           | The broken claim that reads the state without a lock.                                                                                                                                                                                                           |
| `Cancel`                                             | `:190-194`, `connection.ts:151-153`, `internal.ts:81`                    | The signal fires while the claim waits, before or after the server granted the lock. `onInterrupt` destroys the connection, so the session becomes `gone` and the run reports a failure. In the variant the session stays alive and the run goes to `closing`. |
| `Close`                                              | `connection.ts:82-96`, `internal.ts:92`                                  | Variant only: `close` (`giveBack`) restores the session settings datatap changed and returns the connection to the pool. It frees nothing the session holds: the lock and the stage stay with the pooled connection.                                                                                                                             |
| `RecordColumn`                                       | `:290-291`                                                               | `applySchemaChanges` records the new column that arrives with a later batch. Nothing runs on the server.                                                                                                                                                        |
| `StageBatch`                                         | `:208-234`, `statements.ts` `dropStage`                                  | `write`: the first batch runs `DROP TEMPORARY TABLE IF EXISTS` and `CREATE TEMPORARY TABLE` with the columns known now (neither commits implicitly), then each batch inserts into the stage under autocommit.                                                     |
| `AlterStage`                                         | `:217-221`                                                               | `shapeStage` adds a column the stage lacks. `ALTER TABLE` on a temporary table commits implicitly; no transaction is open, so nothing is committed.                                                                                                             |
| `BeginCommit`                                        | `:295-302`                                                               | The engine records the state (`writeState` only records) and calls `commit`, which runs `finish` uninterruptibly (`internal.ts:87-88`).                                                                                                                         |
| `Ensure`                                             | `:129-171`, `:237-243`                                                   | One recorded change: `listColumns`, then `CREATE TABLE` if the table is missing or `ADD COLUMN` if a column is missing. Each DDL commits implicitly; it runs before `START TRANSACTION`, and running it again is a no-op. For a merge, `requireMergeKey` then reads `information_schema.statistics`; it writes nothing, and its failure is a `Fail`.                                         |
| `Start`, `Delete`, `Move`, `WriteState`              | `:245-259`, `statements.ts` `moveRows`                                   | `START TRANSACTION`, `DELETE FROM` for a replace, `INSERT ... SELECT` from the stage, the state upsert. Their effects stay in `pending` until the transaction commits.                                                                                            |
| `SendCommit`, `CommitRuns`                           | `:261`                                                                   | `COMMIT` is sent, and the server applies the pending effects atomically. It can run after the client is `gone`, until the session ends.                                                                                                                          |
| `ReplyArrives`, `DropStage`, `Unlock`                | `:261-267`                                                               | The reply arrives, the phase is `closed`, then `DROP TEMPORARY TABLE` and `RELEASE_LOCK` as best-effort cleanup. The run reports success.                                                                                                                      |
| `Fail`                                               | `:225-234`, `:236-259`, `internal.ts:81-89`                              | A statement fails, or the signal fires during a call other than the lock wait. The phase stays `claimed`, so the engine calls `rollback`.                                                                                                                       |
| `Rollback`, `RollbackDropStage`, `RollbackUnlock`    | `:269-284`                                                               | `abandon` on a live connection: `ROLLBACK`, `DROP TEMPORARY TABLE`, `RELEASE_LOCK`, then the run reports a failure.                                                                                                                                             |
| `ConnectionDrops`                                    | `connection.ts:64-69`, `:154`, `:269-272`                                | The socket fails: `connectionError` is set, so `destroyed` is true, the current call fails and `abandon` sends nothing. In `waitCommit` this is the lost `COMMIT` reply. During the cleanup after `COMMIT` the run still reports success.                          |
| `Kill`                                               | every step                                                               | SIGKILL: no rollback, no report. A `COMMIT` already sent can still run.                                                                                                                                                                                         |
| `SessionEnds`                                        | MySQL server                                                             | The server ends a `gone` session: an open transaction rolls back, a `COMMIT` not yet read is dropped, the temporary table is dropped, every `GET_LOCK` lock is released and a waiting `GET_LOCK` ends.                                                           |

## Bounds and assumptions

- One table, two runs, two keys and one optional column. Each run runs one of four workloads: append `{a}`, upsert `{b}`, replace with no row, replace with `{a, b}` where `b` brings a new column. The table starts missing or with one committed row. One TLC run covers every pair of workloads and both starting tables.
- Each run runs one engine transaction on its own connection. The engine's later transactions on the same connection (`GET_LOCK` is reentrant in one session) are not modelled.
- Every run records a create-table change at claim. The engine records it only for a table it has not seen, so the model allows more than the engine does; `ensureColumns` makes it a no-op on a table that exists.
- A statement other than `COMMIT` is one step that either runs or fails. A lost reply of another statement is `ConnectionDrops`, which ends the session and rolls back, so it is the same as a failure.
- `GET_LOCK` is exclusive per name across sessions, and a session ends when its client disconnects: the server notices a closed socket during a `GET_LOCK` wait (the MDL wait checks the connection) and after any statement. `lock-wait.property.test.ts` checks this on a real server.
- `DELETE FROM` is DML. `DROP TEMPORARY TABLE` and `CREATE TEMPORARY TABLE` do not commit implicitly; `ALTER TABLE`, `CREATE TABLE` and the setup DDL do.
- InnoDB row locks are not modelled. They only make an interleaving the model allows wait; they never add one.
- Not covered: the SQL text and value encoding (`dialect.ts`, `identifiers.ts`), the column type check in `ensureColumns`, a failure of `ROLLBACK` or `RELEASE_LOCK` on a live connection, `readState` outside a transaction, `mysqlSource`, three or more runs, and more than one table per transaction.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff c94dd5d6ae0d4aeefce85634033ded339cf34008 -- packages/mysql/src/transaction.ts packages/mysql/src/statements.ts packages/mysql/src/connection.ts
   ```
2. If you changed the order of statements in `finish` or `abandon`, which statements run inside the transaction, where a wait is interruptible, what `destroy`, `destroyed` or `giveBack` do, or how the stage is shaped, change the actions in `MysqlCommit.tla` to match, and add each new action to `Next` and to `STEP` in `commit.view.mjs`. One action is one statement or one stretch of code that an interrupt or another session cannot split. A DDL step calls `ImplicitCommit`. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the lines in the mapping.
   - If every step can happen, it is a bug. Reproduce it as a test next to the code (`packages/mysql/src/overlap.test.ts`, `lock-wait.property.test.ts`, `cancel.test.ts`, `transaction.test.ts`), then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, tighten that action's guard and name the line that forbids it.
5. Move the sync commit below forward only after the model describes the covered files at the new commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** `c94dd5d6ae0d4aeefce85634033ded339cf34008`
- **Covered files and functions:**
  - `packages/mysql/src/transaction.ts`: `mysqlConnection` (`lock`, `unlock`, the setup lock `:110-121`, `storedState`, `ensureColumns`, `requireMergeKey`), `transaction` (`acquire`, `shapeStage`, `write`, `finish`, `abandon`, `claim`, `applySchemaChanges`, `truncate`, `writeState`, `commit`, `rollback`).
  - `packages/mysql/src/statements.ts`: `dropStage`, `acquireLock`, `releaseLock`, `moveRows`.
  - `packages/mysql/src/connection.ts`: `release`, `giveBack`, `destroy`, `destroyed`, the `error` listener that sets `connectionError`.
- **Replayed against the code at the sync commit, on a real MySQL:** removing `Effect.onInterrupt(() => client.destroy)` from `acquire` fails `packages/mysql/src/lock-wait.property.test.ts`, as `no-destroy-on-interrupt` predicts.
