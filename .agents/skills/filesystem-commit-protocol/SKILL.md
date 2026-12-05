---
name: filesystem-commit-protocol
description: Formally verify the filesystem destination commit, conflict, replace, and crash-cleanup protocol in packages/filesystem/src/filesystem.ts with a deterministic explicit-state BFS model checker. Use whenever changing packages/filesystem/src/filesystem.ts, local-directory.ts, s3.ts, or storage.ts around commit ordering, conditional state writes, StateConflict/StateLocked cleanup, partial upload completion cleanup, replace file deletion, or rollback, or when investigating dangling manifests, stray files, or concurrent writer races.
---

# Filesystem Commit Protocol Verification

`packages/filesystem` builds transactional table commits on object storage and local directories without database transactions or locks. It coordinates staged uploads, a conditional write to `_datatap/<table>.json`, and best-effort cleanup across concurrent writers, network ambiguity, delete failures, and `SIGKILL`. Unit tests cover single traces; this skill checks every reachable interleaving in a bounded model of the protocol.

## Tool choice

This skill runs a zero-dependency deterministic explicit-state BFS model checker in Node.js: [scripts/model-check.mjs](scripts/model-check.mjs).

Neither a JVM/TLC (TLA+) nor Quint is installed on local dev machines or CI runners in this repository, while Node 22, 24, and 26 are already required everywhere. A standalone Node `.mjs` BFS checker runs in ~0.5s with zero installs, explores every reachable state in the bound with canonical state keys, and reconstructs shortest counterexample traces using `filesystem.ts`'s own function names.

## Properties and harms

Every reachable state is checked against four invariants:

1. **NoDanglingManifest**
   - *Property:* Every file key listed in `_datatap/<table>.json` exists in visible storage at every point in time.
   - *Harm if broken:* A reader following the manifest fails with `ENOENT` or `NoSuchKey` and loses committed data.
2. **NoInvisibleManifest**
   - *Property:* No uncompleted (staged) upload key and no duplicate key ever appears in `_datatap/<table>.json`.
   - *Harm if broken:* A reader observes half-written or non-existent staged files in the committed manifest.
3. **NoLostCommittedWrite**
   - *Property:* Every manifest write advances strictly from the version the writer claimed (CAS), and an `append` write preserves every file present in the previously committed manifest.
   - *Harm if broken:* Two concurrent runs silently overwrite each other's manifest, dropping committed files and cursor progress.
4. **NoStrayAfterCleanAbortOrConflict**
   - *Property:* Once all writers terminate cleanly without an ambiguous storage error, a failed `removeFiles` delete, a failed `upload.abort()`, or `SIGKILL`, every visible file in storage is listed in the manifest, no staged uploads remain, and no state `.lock` file remains.
   - *Harm if broken:* Failed, rolled-back, conflicted, or replaced runs leak orphaned files into `<table>/*` (causing glob readers to see duplicate or unreferenced rows) or leave temp uploads in `_datatap/tmp/` or S3 multipart uploads.

## Run the check

Run from the repository root:

```sh
node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs
```

Expected output for the baseline model:

- Exits `0`, prints `PASS [baseline] configs=30 states=244400 transitions=504010` (~0.5s).

To prove the checker still catches protocol regressions across all four invariants:

```sh
node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs --verify-variants
```

This runs `baseline` (must pass) plus seven broken protocol variants (each must fail on its predicted invariant with a shortest counterexample trace):

| Variant | Injected break | Predicted violation |
| --- | --- | --- |
| `delete-on-ambiguous-write` | `commitState` deletes `newKeys` on any `storage.write` error instead of only `StateConflict` and `StateLocked` | `NoDanglingManifest` |
| `delete-old-before-state-write` | `replace` deletes `base.files` before `storage.write` succeeds | `NoDanglingManifest` |
| `write-state-before-complete` | `commit` writes `_datatap/<table>.json` before `completeFiles()` makes uploads visible | `NoInvisibleManifest` |
| `unconditional-state-write` | `commitState` omits the `ifVersion` CAS check on `storage.write` | `NoLostCommittedWrite` |
| `skip-conflict-cleanup` | `commitState` omits `removeFiles(newKeys)` on `StateConflict` | `NoStrayAfterCleanAbortOrConflict` |
| `skip-locked-cleanup` | `commitState` omits `removeFiles(newKeys)` on `StateLocked` | `NoStrayAfterCleanAbortOrConflict` |
| `skip-partial-complete-cleanup` | `commit` omits `tapError` `removeFiles(completed)` when a later `upload.complete()` fails | `NoStrayAfterCleanAbortOrConflict` |

Run a single variant or list all variants with:

```sh
node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs --variant <name>
node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs --list-variants
```

## Code-to-model mapping

Each atomic transition in `scripts/model-check.mjs` corresponds directly to code in `packages/filesystem/src/` and the engine transaction wrapper in `packages/core/src/engine/`:

| Model state / step | Code location | What it models |
| --- | --- | --- |
| `claim(table) -> loadState()` | `packages/filesystem/src/filesystem.ts:200-205`, `:52-83` | Reads `_datatap/<table>.json` version and `files` into `claimed`. |
| `truncate(table)` | `packages/filesystem/src/filesystem.ts:207-210`, `packages/core/src/engine/load.ts:88-90` | Marks `entry.truncated = true` for `replace` when prior state exists. |
| `insert() -> openFile` / `closeFile` | `packages/filesystem/src/filesystem.ts:119-155` | Creates staged uploads (`storage.upload(key)`), writes parts, and rotates files on Parquet schema widening (`closeFile`). Failures enter `ROLLBACK`. |
| `writeState` / `extract error / SIGTERM` | `packages/filesystem/src/filesystem.ts:221-224`, `packages/core/src/engine/client.ts:134-150` | Records `written` and enters `commit()`, or fails before `commit()` so the engine calls `rollback()`. |
| `commit() -> completeFiles() -> closeFile` | `packages/filesystem/src/filesystem.ts:162-164`, `:119-130` | Moves open file to `pendingFiles` and writes footer before completing uploads. |
| `completeFiles() -> upload.complete(key)` | `packages/filesystem/src/filesystem.ts:165-168`, `:226-236`; `local-directory.ts:108-114`; `s3.ts:203-224` | Moves `key` from `staged` to `visible` and sets `completed = true`; models clean failure (not visible) and ambiguous failure (became visible before error). On error, `tapError` queues `completed` files for `removeFiles`. |
| `storage.write()` lock acquire / `StateLocked` / lock release | `packages/filesystem/src/local-directory.ts:71-97` | Exclusive `.lock` creation (`open(lock, "wx")`), `StateLocked` on contention or stale lock after `SIGKILL`, and `rm(lock)` in `finally`. S3's lock-free conditional `PutObject` (`s3.ts:134-157`) is the subset where acquire, CAS, and release run consecutively. |
| `storage.write(ifVersion)` CAS / `StateConflict` / `AmbiguousError` | `packages/filesystem/src/filesystem.ts:171-191`; `local-directory.ts:82-92`; `s3.ts:136-156` | Atomic conditional manifest update. `StateConflict` and `StateLocked` trigger `removeFiles(newKeys)`. Any other error (`AmbiguousError`) nondeterministically persists or does not persist the manifest and leaves `newKeys` untouched. |
| `removeFiles(base.files)` on `replace` | `packages/filesystem/src/filesystem.ts:192-196`, `:85-91` | Deletes each obsolete file from `base.files` one by one after `storage.write` succeeds; each delete may succeed or fail (logged and ignored, continuing to remaining files). |
| `rollback() -> upload.abort(key)` | `packages/filesystem/src/filesystem.ts:242-253`; `packages/core/src/engine/client.ts:141-149` | Aborts each uncompleted file (`completed === false`) one by one; each abort may succeed or fail (logged and ignored). |
| `SIGKILL` | Any non-terminal step after `INIT` | Immediately terminates the writer without running `tapError`, `removeFiles`, `finally`, or `rollback()`, leaving any staged upload, completed file, or `.lock` file in storage. |

## Bounds and assumptions

**Verified bound:**

- 1 table, 2 concurrent writers (`w1`, `w2`).
- Each writer runs one of 5 workloads: `append(1f)`, `append(2f)`, `replace(0f)`, `replace(1f)`, or `replace(2f)` (2 files captures Parquet schema widening; 0 files captures empty `replace`).
- 2 initial storage states: fresh table (`manifest = null`) and pre-existing committed state (`v0: [old0]`).
- Up to symmetry of `(w1, w2)`, this covers all 30 initial configurations (244,400 reachable states, 504,010 transitions).

**Assumptions and what is NOT covered:**

- **Unique file keys:** Assumes `fileName` (`<table>/<loadId>-<random36^6>.<format>`) never collides across uploads.
- **One table per transaction:** Matches `packages/core/src/engine/load.ts` (`loadResource`). Direct low-level `EffectTransaction` callers that insert into multiple tables inside one transaction, or skip `claim()` or `writeState()`, are not modeled. Note that `filesystem.ts:172` falls back to `loadState` when `claim()` was skipped; if that fallback read fails after `completeFiles()` succeeded, the completed files are not cleaned up.
- **Monotonic versions vs content-hash ABA:** The model assigns strictly increasing manifest versions (`v0 -> v1 -> v2`). Both `localDirectory` (SHA-256 of JSON body) and S3 (`ETag` for single-part `PutObject`) use content hashes. Because new file keys are unique, any manifest with non-empty `files` can never hash-collide with an earlier version after changing; only an identical empty-`files` payload with identical engine `state` could produce the same hash, where `base.files` is empty so no files are lost or deleted.
- **Single-key backend atomicity:** Assumes POSIX atomic `rename` + `O_EXCL` lock creation in `localDirectory`, and S3 conditional `PutObject` (`IfMatch` / `IfNoneMatch`) atomicity. Network filesystems without atomic `O_EXCL` or S3-compatible stores that ignore conditional headers violate these assumptions.
- **Out of scope:** 3+ concurrent writers, Parquet/JSONL row encoding and schema evolution, `InvalidStateObject` JSON decoding, and S3 multipart part-size buffering (covered by Vitest unit/property tests and the `verify` skill).

## Workflow when changing covered code

1. **Check whether your change touches covered files (committed or uncommitted):**
   ```sh
   git diff e2a80355447195abd4cf2ea4f40d928ebd37764d -- \
     packages/filesystem/src/filesystem.ts \
     packages/filesystem/src/local-directory.ts \
     packages/filesystem/src/s3.ts \
     packages/filesystem/src/storage.ts
   ```
2. **Sync the model to your code change:** If you changed commit ordering, error handling, locking, cleanup, or rollback, update `scripts/model-check.mjs` so every atomic step and branch matches the new code.
3. **Run the checker and variant proofs:**
   ```sh
   node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs
   node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs --verify-variants
   ```
4. **Tell a real bug from a modeling error:**
   - Walk the shortest counterexample step by step against the real lines in `filesystem.ts`, `local-directory.ts`, `s3.ts`, and `packages/core/src/engine/client.ts`.
   - If every step in the trace can happen in real execution, it is a real protocol bug: add a failing test in `packages/filesystem/src/filesystem.test.ts` or `overlap.test.ts` and fix the implementation. Never weaken an invariant to make a real bug pass.
   - If a step in the trace is impossible in the real code (an over-approximation in the model), tighten that transition guard in `scripts/model-check.mjs` and note the exact code line that forbids it.
5. **Update the sync commit:** Only move the `Sync commit` below forward after confirming `scripts/model-check.mjs` accurately models the covered files at the new commit and both commands above exit `0`. Use `/maintain-formal-verification-skill` to reconcile drift after changes that skipped this check.

## Coverage record

- **Sync commit:** `e2a80355447195abd4cf2ea4f40d928ebd37764d`
- **Covered files and functions:**
  - `packages/filesystem/src/filesystem.ts`: `loadState` (`:52-83`), `removeFiles` (`:85-91`), `closeFile` (`:119-130`), `openFile` (`:132-138`), `insert` (`:140-155`), `completeFiles` (`:162-169`), `commitState` (`:171-197`), `claim` (`:200-205`), `truncate` (`:207-210`), `writeState` (`:221-224`), `commit` (`:225-241`), `rollback` (`:242-253`).
  - `packages/filesystem/src/local-directory.ts`: `write` (`:71-97`), `upload` (`:99-120`), `read` (`:123-127`), `delete` (`:130`).
  - `packages/filesystem/src/s3.ts`: `read` (`:115-132`), `write` (`:134-157`), `upload` (`:159-233`), `delete` (`:239-241`).
  - `packages/filesystem/src/storage.ts`: `Storage`, `Upload`, `WriteCondition` (`:8-24`).
