---
name: filesystem-commit-protocol
description: Formally verify the filesystem destination commit, conflict, replace, merge rewrite, ambiguous-write recovery, orphan cleanup, and crash-cleanup protocol in packages/filesystem/src/filesystem.ts with a deterministic explicit-state BFS model checker. Use whenever changing packages/filesystem/src/filesystem.ts, local-directory.ts, s3.ts, or storage.ts around commit ordering, conditional state writes, StateConflict/StateLocked cleanup, partial upload completion cleanup, replace or merge file deletion, the re-read after an ambiguous state write, orphan cleanup, or rollback, or when investigating dangling manifests, stray files, or concurrent writer races.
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

- Exits `0`, prints `PASS [baseline] configs=42 states=1572976 transitions=3349351` (~5s).

To prove the checker still catches protocol regressions across all four invariants:

```sh
node .agents/skills/filesystem-commit-protocol/scripts/model-check.mjs --verify-variants
```

This runs `baseline` (must pass) plus eleven broken protocol variants (each must fail on its predicted invariant with a shortest counterexample trace):

| Variant | Injected break | Predicted violation |
| --- | --- | --- |
| `delete-on-ambiguous-write` | `writeManifest` deletes `runKeys()` on any `storage.write` error without reading the state object again | `NoDanglingManifest` |
| `recover-deletes-all-run-keys` | `confirmWritten` counts a write as landed only when the re-read state lists every new file, and otherwise deletes all `runKeys()` (the code before d296e17) | `NoDanglingManifest` |
| `cleanup-keeps-own-manifest` | `removeOrphans` keeps only this run's own manifest instead of the state object read again after the listing (the code before d296e17) | `NoDanglingManifest` |
| `cleanup-ignores-age` | `removeOrphans` deletes unlisted files of writers that are still running, as with a `minAgeMs` shorter than a run | `NoDanglingManifest` |
| `skip-rewrite-abort` | `storeRewrite` does not abort the upload of a rewritten copy when `part` or `complete` fails | `NoStrayAfterCleanAbortOrConflict` |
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
| `claim(table) -> loadState()` | `filesystem.ts` `claim`; `state.ts` `loadState` | Reads `_datatap/<table>.json` version and `files` into `claimed`. |
| `truncate(table)` | `filesystem.ts` `truncate`; `packages/core/src/engine/load.ts` | Marks `entry.truncated = true` for `replace` when prior state exists. |
| `insert() -> openFile` / `closeFile` | `filesystem.ts` `openFile`, `closeFile`, `write` | Creates staged uploads (`storage.upload(key)`), writes parts, and rotates files on Parquet schema widening (`closeFile`). Failures enter `ROLLBACK`. |
| `writeState` / `extract error / SIGTERM` | `filesystem.ts` `writeState`; `packages/core/src/engine/client.ts` | Records `written` and enters `commit()`, or fails before `commit()` so the engine calls `rollback()`. |
| `commit() -> completeFiles() -> closeFile` | `filesystem.ts` `completeFiles`, `closeFile` | Moves open file to `pendingFiles` and writes footer before completing uploads. |
| `completeFiles() -> upload.complete(key)` | `filesystem.ts` `completeFiles`, `commit`; `local-directory.ts` `upload`; `s3.ts` `upload` | Moves `key` from `staged` to `visible` and sets `completed = true`; models clean failure (not visible) and ambiguous failure (became visible before error). On error, `tapError` queues `completed` files for `removeFiles`. |
| `storage.write()` lock acquire / `StateLocked` / lock release | `packages/filesystem/src/local-directory.ts:71-97` | Exclusive `.lock` creation (`open(lock, "wx")`), `StateLocked` on contention or stale lock after `SIGKILL`, and `rm(lock)` in `finally`. S3's lock-free conditional `PutObject` (`s3.ts:134-157`) is the subset where acquire, CAS, and release run consecutively. |
| `manifestOf() -> mergeFile()` (`MERGE`) | `filesystem.ts` `manifestOf`, `mergeFile`, `storeRewrite`; `merge.ts` `losers`, `rewrite` | For a `merge` run, each previous file is kept, rewritten into a new completed key (`<w>_r<n>`), or dropped; a rewritten or dropped file becomes obsolete. A read of a file that is gone or fails, or a failed rewrite upload (aborted), fails the commit, and `tapError` removes the completed files and rewrites. |
| `storage.write(ifVersion)` CAS / `StateConflict` / `AmbiguousError` | `filesystem.ts` `writeManifest`; `local-directory.ts` `write`; `s3.ts` `write` | Atomic conditional manifest update. `StateConflict` and `StateLocked` trigger `removeFiles(runKeys())`. Any other error (`AmbiguousError`) nondeterministically persists or does not persist the manifest and moves to `RECOVER_READ`. |
| `confirmWritten()` (`RECOVER_READ`) | `filesystem.ts` `confirmWritten` | A separate step, so the other writer can commit between the write and the re-read. A failed re-read keeps every file and fails. Otherwise the write counts as landed when the state lists one of `runKeys()`, or holds exactly the intended files (with the same engine state, chosen nondeterministically). Either way the run deletes the `runKeys()` the state does not list, then continues like a commit (landed) or fails. |
| `removeOrphans()` (`CLEAN_LIST`, `CLEAN_REREAD`) | `filesystem.ts` `removeOrphans` | After each commit: list `<table>/` and `_datatap/tmp/`, keeping only keys older than `minAgeMs`; then read the state object again and delete the listed keys it does not list. A failed list or read skips the cleanup. |
| `removeFiles(manifest.obsolete)` | `filesystem.ts` `writeManifest`, `removeFiles` | Deletes each obsolete file (`base.files` for `replace`, the rewritten or dropped files for `merge`) one by one after `storage.write` succeeds; each delete may succeed or fail (logged and ignored, continuing to remaining files). |
| `rollback() -> upload.abort(key)` | `filesystem.ts` `rollback`; `packages/core/src/engine/client.ts` | Aborts each uncompleted file (`completed === false`) one by one; each abort may succeed or fail (logged and ignored). |
| `SIGKILL` | Any non-terminal step after `INIT` | Immediately terminates the writer without running `tapError`, `removeFiles`, `finally`, or `rollback()`, leaving any staged upload, completed file, or `.lock` file in storage. |

## Bounds and assumptions

**Verified bound:**

- 1 table, 2 concurrent writers (`w1`, `w2`).
- Each writer runs one of 6 workloads: `append(1f)`, `append(2f)`, `replace(0f)`, `replace(1f)`, `replace(2f)`, or `merge(1f)` (2 files captures Parquet schema widening; 0 files captures empty `replace`; `merge` keeps, rewrites or drops each previous file).
- 2 initial storage states: fresh table (`manifest = null`) and pre-existing committed state (`v0: [old0]`).
- Up to symmetry of `(w1, w2)`, this covers all 42 initial configurations (1,572,976 reachable states, 3,349,351 transitions).

**Assumptions and what is NOT covered:**

- **Orphan age contract:** A key counts as older than `minAgeMs` only when the writer that created it has terminated (committed, aborted or killed). This is the documented contract that `minAgeMs` is longer than any run takes from completing its first file to committing, and longer than any pause between batches of a local run. The `cleanup-ignores-age` variant shows the invariant breaks without it.
- **Merge reads:** A rewrite reads a previous file atomically; in-run duplicate keys in the run's own new files are not modeled (they only rewrite the run's own uncommitted file).

- **Unique file keys:** Assumes `fileName` (`<table>/<loadId>-<random36^6>.<format>`) never collides across uploads.
- **One table per transaction:** Matches `packages/core/src/engine/load.ts` (`loadResource`). Direct low-level `EffectTransaction` callers that insert into multiple tables inside one transaction, or skip `claim()` or `writeState()`, are not modeled. Note that `commit` in `filesystem.ts` falls back to `loadState` when `claim()` was skipped; that read runs inside the same `tapError` as `completeFiles()`, so a failed fallback read removes the completed files.
- **Monotonic versions vs content-hash ABA:** The model assigns strictly increasing manifest versions (`v0 -> v1 -> v2`). Both `localDirectory` (SHA-256 of JSON body) and S3 (`ETag` for single-part `PutObject`) use content hashes. Because new file keys are unique, any manifest with non-empty `files` can never hash-collide with an earlier version after changing; only an identical empty-`files` payload with identical engine `state` could produce the same hash, where `base.files` is empty so no files are lost or deleted.
- **Single-key backend atomicity:** Assumes POSIX atomic `rename` + `O_EXCL` lock creation in `localDirectory`, and S3 conditional `PutObject` (`IfMatch` / `IfNoneMatch`) atomicity. Network filesystems without atomic `O_EXCL` or S3-compatible stores that ignore conditional headers violate these assumptions.
- **Out of scope:** 3+ concurrent writers, Parquet/JSONL row encoding and schema evolution, `InvalidStateObject` JSON decoding, and S3 multipart part-size buffering (covered by Vitest unit/property tests and the `verify` skill).

## Workflow when changing covered code

1. **Check whether your change touches covered files (committed or uncommitted):**
   ```sh
   git diff 1e2941f84ffc904d65c5e9ed0aeed2a7cce72620 -- \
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

- **Sync commit:** `1e2941f84ffc904d65c5e9ed0aeed2a7cce72620`
- **Covered files and functions:**
  - `packages/filesystem/src/filesystem.ts`: `removeFiles`, `removeOrphans`, `conflictIfChanged`, `closeFile`, `openFile`, `write`, `upsert`, `completeFiles`, `storeRewrite`, `mergeFile`, `manifestOf`, `confirmWritten`, `writeManifest`, `claim`, `truncate`, `writeState`, `commit`, `rollback`.
  - `packages/filesystem/src/state.ts`: `loadState`, `isConflict`.
  - `packages/filesystem/src/local-directory.ts`: `write`, `upload`, `read`, `delete`, `list`.
  - `packages/filesystem/src/s3.ts`: `read`, `write`, `upload`, `delete`, `list`.
  - `packages/filesystem/src/storage.ts`: `Storage`, `Upload`, `WriteCondition`, `ListedObject`.
