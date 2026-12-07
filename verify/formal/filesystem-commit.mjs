#!/usr/bin/env node

import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const INVARIANTS = [
  "NoDanglingManifest",
  "NoInvisibleManifest",
  "NoLostCommittedWrite",
  "NoStrayAfterCleanAbortOrConflict",
];

const VARIANTS = {
  baseline: {
    description:
      "Faithful model of packages/filesystem/src/filesystem.ts (claim, truncate, insert/closeFile/openFile, completeFiles + partial-failure cleanup, merge rewrites, conditional storage.write + conflict/lock cleanup, recovery re-read after an ambiguous write, post-commit obsolete delete, orphan cleanup, rollback, SIGKILL).",
    expectedFailure: null,
  },
  "delete-on-ambiguous-write": {
    description:
      "Broken variant: writeManifest deletes runKeys on ANY storage.write error without reading the state object again.",
    expectedFailure: "NoDanglingManifest",
  },
  "recover-deletes-all-run-keys": {
    description:
      "Broken variant (pre-d296e17 confirmWritten): after an ambiguous write, the run counts as landed only when the state object lists every new file, and otherwise deletes all runKeys.",
    expectedFailure: "NoDanglingManifest",
  },
  "cleanup-keeps-own-manifest": {
    description:
      "Broken variant (pre-d296e17 removeOrphans): orphan cleanup keeps only this run's own manifest instead of the state object read again after the listing.",
    expectedFailure: "NoDanglingManifest",
  },
  "cleanup-ignores-age": {
    description:
      "Broken variant: orphan cleanup deletes unlisted files of writers that are still running (minAgeMs shorter than a run).",
    expectedFailure: "NoDanglingManifest",
  },
  "skip-rewrite-abort": {
    description:
      "Broken variant: storeRewrite does not abort the upload of a rewritten copy when part or complete fails.",
    expectedFailure: "NoStrayAfterCleanAbortOrConflict",
  },
  "delete-old-before-state-write": {
    description:
      "Broken variant: replace calls removeFiles(base.files) BEFORE storage.write succeeds.",
    expectedFailure: "NoDanglingManifest",
  },
  "write-state-before-complete": {
    description:
      "Broken variant: commit calls commitState BEFORE completeFiles finishes making uploads visible.",
    expectedFailure: "NoInvisibleManifest",
  },
  "unconditional-state-write": {
    description: "Broken variant: commitState omits the ifVersion CAS check on storage.write.",
    expectedFailure: "NoLostCommittedWrite",
  },
  "skip-conflict-cleanup": {
    description: "Broken variant: commitState omits removeFiles(newKeys) on StateConflict.",
    expectedFailure: "NoStrayAfterCleanAbortOrConflict",
  },
  "skip-locked-cleanup": {
    description: "Broken variant: commitState omits removeFiles(newKeys) on StateLocked.",
    expectedFailure: "NoStrayAfterCleanAbortOrConflict",
  },
  "skip-partial-complete-cleanup": {
    description:
      "Broken variant: commit omits tapError removeFiles(completed) when a later upload.complete() fails.",
    expectedFailure: "NoStrayAfterCleanAbortOrConflict",
  },
};

const WORKLOADS = [
  { mode: "append", targetFiles: 1 },
  { mode: "append", targetFiles: 2 },
  { mode: "replace", targetFiles: 0 },
  { mode: "replace", targetFiles: 1 },
  { mode: "replace", targetFiles: 2 },
  { mode: "merge", targetFiles: 1 },
];

const cloneWriter = (w) => ({
  id: w.id,
  mode: w.mode,
  targetFiles: w.targetFiles,
  pc: w.pc,
  claimedVersion: w.claimedVersion,
  claimedFiles: w.claimedFiles.slice(),
  truncated: w.truncated,
  openFile: w.openFile,
  pendingFiles: w.pendingFiles.slice(),
  completedCount: w.completedCount,
  deleteQueue: w.deleteQueue.slice(),
  deleteContext: w.deleteContext,
  abortQueue: w.abortQueue.slice(),
  mergeQueue: w.mergeQueue.slice(),
  rewrites: w.rewrites.slice(),
  obsolete: w.obsolete.slice(),
  intended: w.intended === null ? null : w.intended.slice(),
  listed: w.listed.slice(),
});

const cloneState = (s) => ({
  manifest:
    s.manifest === null ? null : { version: s.manifest.version, files: s.manifest.files.slice() },
  nextVersion: s.nextVersion,
  visible: s.visible.slice(),
  staged: s.staged.slice(),
  stateLock: s.stateLock,
  ambiguousOccurred: s.ambiguousOccurred,
  deleteFailed: s.deleteFailed,
  abortFailed: s.abortFailed,
  killOccurred: s.killOccurred,
  lostWriteViolation: s.lostWriteViolation,
  writers: [cloneWriter(s.writers[0]), cloneWriter(s.writers[1])],
});

const addUniqueSorted = (arr, item) => {
  if (arr.includes(item)) {return arr;}
  const next = arr.slice();
  next.push(item);
  next.sort();
  return next;
};

const removeItem = (arr, item) => arr.filter((x) => x !== item);

const enterRollback = (nw) => {
  nw.abortQueue = [
    ...nw.pendingFiles.slice(nw.completedCount),
    ...(nw.openFile !== null ? [nw.openFile] : []),
  ];
  nw.pc = "ROLLBACK";
};

const writerKey = (w) =>
  `${w.pc}|${w.claimedVersion === undefined ? "u" : w.claimedVersion === null ? "n" : w.claimedVersion}|${w.claimedFiles.join(",")}|${w.truncated ? 1 : 0}|${w.openFile ?? ""}|${w.pendingFiles.join(",")}|${w.completedCount}|${w.deleteQueue.join(",")}|${w.deleteContext}|${w.abortQueue.join(",")}|${w.mergeQueue.join(",")}|${w.rewrites.join(",")}|${w.obsolete.join(",")}|${w.intended === null ? "-" : w.intended.join(",")}|${w.listed.join(",")}`;

const stateKey = (s) => {
  const m = s.manifest === null ? "null" : `${s.manifest.version}:${s.manifest.files.join(",")}`;
  return `${m}#${s.nextVersion}#${s.visible.join(",")}#${s.staged.join(",")}#${s.stateLock ?? ""}#${s.ambiguousOccurred ? 1 : 0}${s.deleteFailed ? 1 : 0}${s.abortFailed ? 1 : 0}${s.killOccurred ? 1 : 0}${s.lostWriteViolation ? 1 : 0}#${writerKey(s.writers[0])}#${writerKey(s.writers[1])}`;
};

const checkInvariants = (s) => {
  const violations = [];

  if (s.manifest !== null) {
    const visibleSet = new Set(s.visible);
    const stagedSet = new Set(s.staged);
    const seenManifest = new Set();
    let invisible = false;
    let dangling = false;

    for (const key of s.manifest.files) {
      if (stagedSet.has(key) || seenManifest.has(key)) {
        invisible = true;
      }
      seenManifest.add(key);
      if (!visibleSet.has(key)) {
        dangling = true;
      }
    }

    if (invisible) {
      violations.push({
        invariant: "NoInvisibleManifest",
        detail: `Manifest v${s.manifest.version} [${s.manifest.files.join(", ")}] references an uncompleted/staged or duplicate key (staged=[${s.staged.join(", ")}]).`,
      });
    }

    if (dangling) {
      const missing = s.manifest.files.filter((k) => !visibleSet.has(k));
      violations.push({
        invariant: "NoDanglingManifest",
        detail: `Manifest v${s.manifest.version} references missing visible file(s) [${missing.join(", ")}] (visible=[${s.visible.join(", ")}]).`,
      });
    }
  }

  if (s.lostWriteViolation !== null) {
    violations.push({
      invariant: "NoLostCommittedWrite",
      detail: s.lostWriteViolation,
    });
  }

  const allCleanlyTerminated = s.writers.every((w) => w.pc === "COMMITTED" || w.pc === "ABORTED");
  if (
    allCleanlyTerminated &&
    !s.ambiguousOccurred &&
    !s.deleteFailed &&
    !s.abortFailed &&
    !s.killOccurred
  ) {
    const manifestSet = new Set(s.manifest === null ? [] : s.manifest.files);
    const strays = s.visible.filter((k) => !manifestSet.has(k));
    if (strays.length > 0 || s.staged.length > 0 || s.stateLock !== null) {
      violations.push({
        invariant: "NoStrayAfterCleanAbortOrConflict",
        detail: `Clean termination left strays=[${strays.join(", ")}], staged=[${s.staged.join(", ")}], stateLock=${s.stateLock ?? "null"} (manifest=[${s.manifest === null ? "none" : s.manifest.files.join(", ")}]).`,
      });
    }
  }

  return violations;
};

const applyManifestWrite = (nextState, w, nextFiles) => {
  const prev = nextState.manifest;
  const prevVersion = prev === null ? null : prev.version;

  if (prevVersion !== w.claimedVersion) {
    nextState.lostWriteViolation = `${w.id} overwrote manifest v${prevVersion ?? "null"} while claiming v${w.claimedVersion ?? "null"} (prev=[${prev === null ? "" : prev.files.join(", ")}], next=[${nextFiles.join(", ")}]).`;
  } else if (!w.truncated && prev !== null) {
    const nextSet = new Set(nextFiles);
    const replaced = new Set(w.obsolete);
    const dropped = prev.files.filter((k) => !nextSet.has(k) && !replaced.has(k));
    if (dropped.length > 0) {
      nextState.lostWriteViolation = `${w.id} (${w.mode}) dropped previously committed file(s) [${dropped.join(", ")}] that it did not replace.`;
    }
  }

  const assignedVersion = nextState.nextVersion;
  nextState.nextVersion += 1;
  nextState.manifest = { version: assignedVersion, files: nextFiles };
};

const isTerminal = (pc) => pc === "COMMITTED" || pc === "ABORTED" || pc === "KILLED";

const runKeys = (w) => [...w.pendingFiles, ...w.rewrites];

const obsoleteKeys = (w) =>
  w.truncated ? w.claimedFiles.slice() : w.mode === "merge" ? w.obsolete.slice() : [];

const sameFiles = (left, right) =>
  left.length === right.length && left.every((key) => right.includes(key));

const ownerOf = (state, key) => state.writers.find((w) => key.startsWith(`${w.id}_`));

const oldEnough = (state, key, variant) => {
  if (variant === "cleanup-ignores-age") {return true;}
  const owner = ownerOf(state, key);
  return owner === undefined || isTerminal(owner.pc);
};

const afterCommitDeletes = (nw) => {
  const obsolete = obsoleteKeys(nw);
  if (obsolete.length > 0) {
    nw.deleteQueue = obsolete;
    nw.deleteContext = "replace";
    nw.pc = "CLEANUP_FILES";
  } else {
    nw.pc = "CLEAN_LIST";
  }
};

const mergeFailed = (nw) => {
  nw.deleteQueue = [...nw.pendingFiles.slice(0, nw.completedCount), ...nw.rewrites];
  nw.deleteContext = "partialComplete";
  nw.pc = "CLEANUP_FILES";
};

const ambiguousWrite = (ns, nw, variant) => {
  ns.stateLock = null;
  ns.ambiguousOccurred = true;
  if (variant === "delete-on-ambiguous-write" && runKeys(nw).length > 0) {
    nw.deleteQueue = runKeys(nw);
    nw.deleteContext = "conflict";
    nw.pc = "CLEANUP_FILES";
  } else {
    nw.pc = "RECOVER_READ";
  }
};

const nextTransitions = (state, variant) => {
  const results = [];

  for (let wi = 0; wi < 2; wi += 1) {
    const w = state.writers[wi];
    if (isTerminal(w.pc)) {continue;}

    const pushNext = (label, mutate) => {
      const next = cloneState(state);
      mutate(next, next.writers[wi]);
      results.push({ action: `${w.id}: ${label}`, state: next });
    };

    if (w.pc !== "INIT") {
      pushNext("SIGKILL (process killed mid-run)", (ns, nw) => {
        nw.pc = "KILLED";
        ns.killOccurred = true;
      });
    }

    switch (w.pc) {
      case "INIT": {
        pushNext("claim(table) -> loadState()", (ns, nw) => {
          if (ns.manifest === null) {
            nw.claimedVersion = null;
            nw.claimedFiles = [];
          } else {
            nw.claimedVersion = ns.manifest.version;
            nw.claimedFiles = ns.manifest.files.slice();
          }
          nw.mergeQueue = nw.mode === "merge" ? nw.claimedFiles.slice() : [];
          nw.pc = nw.mode === "replace" && nw.claimedVersion !== null ? "TRUNCATE" : "INSERTING";
        });
        break;
      }

      case "TRUNCATE": {
        pushNext("truncate(table) -> entry.truncated = true", (_ns, nw) => {
          nw.truncated = true;
          nw.pc = "INSERTING";
        });
        break;
      }

      case "INSERTING": {
        const created = w.pendingFiles.length + (w.openFile !== null ? 1 : 0);

        if (created < w.targetFiles) {
          if (w.openFile !== null) {
            const closing = w.openFile;
            pushNext(`insert() -> closeFile(${closing}) [Parquet schema widening]`, (_ns, nw) => {
              nw.openFile = null;
              nw.pendingFiles.push(closing);
            });
            pushNext(`insert() -> closeFile(${closing}) fails`, (_ns, nw) => {
              nw.openFile = null;
              nw.pendingFiles.push(closing);
              enterRollback(nw);
            });
          } else {
            const key = `${w.id}_${created}`;
            pushNext(`insert() -> openFile(${key}) + upload.part()`, (ns, nw) => {
              ns.staged = addUniqueSorted(ns.staged, key);
              nw.openFile = key;
            });
            pushNext(`insert() -> openFile(${key}) + upload.part() fails`, (ns, nw) => {
              ns.staged = addUniqueSorted(ns.staged, key);
              nw.openFile = key;
              enterRollback(nw);
            });
          }
        } else {
          pushNext("writeState(table, state) -> enter commit()", (_ns, nw) => {
            nw.pc = "COMMIT_CLOSE";
          });
          if (created > 0) {
            pushNext("extract error / SIGTERM before writeState() -> rollback()", (_ns, nw) => {
              enterRollback(nw);
            });
          }
        }
        break;
      }

      case "COMMIT_CLOSE": {
        if (w.openFile !== null) {
          const closing = w.openFile;
          pushNext(`commit() -> completeFiles() -> closeFile(${closing})`, (_ns, nw) => {
            nw.openFile = null;
            nw.pendingFiles.push(closing);
            nw.pc = variant === "write-state-before-complete" ? "WRITE_LOCK" : "COMMIT_COMPLETE";
          });
          pushNext(`commit() -> completeFiles() -> closeFile(${closing}) fails`, (_ns, nw) => {
            nw.openFile = null;
            nw.pendingFiles.push(closing);
            enterRollback(nw);
          });
        } else {
          pushNext("commit() -> completeFiles() [0 files]", (_ns, nw) => {
            nw.pc = variant === "write-state-before-complete" ? "WRITE_LOCK" : "COMMIT_COMPLETE";
          });
        }
        break;
      }

      case "COMMIT_COMPLETE": {
        if (w.completedCount < w.pendingFiles.length) {
          const key = w.pendingFiles[w.completedCount];
          pushNext(`completeFiles() -> upload.complete(${key}) ok`, (ns, nw) => {
            ns.staged = removeItem(ns.staged, key);
            ns.visible = addUniqueSorted(ns.visible, key);
            nw.completedCount += 1;
          });
          pushNext(`completeFiles() -> upload.complete(${key}) fails (not visible)`, (_ns, nw) => {
            if (variant === "skip-partial-complete-cleanup" || nw.completedCount === 0) {
              enterRollback(nw);
            } else {
              nw.deleteQueue = nw.pendingFiles.slice(0, nw.completedCount);
              nw.deleteContext = "partialComplete";
              nw.pc = "CLEANUP_FILES";
            }
          });
          pushNext(
            `completeFiles() -> upload.complete(${key}) AmbiguousError (became visible!)`,
            (ns, nw) => {
              ns.staged = removeItem(ns.staged, key);
              ns.visible = addUniqueSorted(ns.visible, key);
              ns.ambiguousOccurred = true;
              if (variant === "skip-partial-complete-cleanup" || nw.completedCount === 0) {
                enterRollback(nw);
              } else {
                nw.deleteQueue = nw.pendingFiles.slice(0, nw.completedCount);
                nw.deleteContext = "partialComplete";
                nw.pc = "CLEANUP_FILES";
              }
            },
          );
        } else if (
          variant === "delete-old-before-state-write" &&
          w.truncated &&
          w.claimedFiles.length > 0
        ) {
          pushNext(
            "commitState() [BROKEN] -> removeFiles(base.files) before storage.write()",
            (_ns, nw) => {
              nw.deleteQueue = nw.claimedFiles.slice();
              nw.deleteContext = "replaceBeforeWrite";
              nw.pc = "CLEANUP_FILES";
            },
          );
        } else if (w.mergeQueue.length > 0) {
          pushNext("commit() -> manifestOf() -> mergeFile(previous files)", (_ns, nw) => {
            nw.pc = "MERGE";
          });
        } else {
          pushNext("commit() -> commitState()", (_ns, nw) => {
            nw.pc = "WRITE_LOCK";
          });
        }
        break;
      }

      case "MERGE": {
        if (w.mergeQueue.length === 0) {
          pushNext("manifestOf() done -> writeManifest()", (_ns, nw) => {
            nw.pc = "WRITE_LOCK";
          });
          break;
        }
        const base = w.mergeQueue[0];
        const rewrite = `${w.id}_r${w.rewrites.length}`;
        if (!state.visible.includes(base)) {
          pushNext(
            `merge.losers(${base}) read fails (file gone) -> conflictIfChanged -> commit fails`,
            (_ns, nw) => {
              mergeFailed(nw);
            },
          );
          break;
        }
        pushNext(`merge.losers(${base}) -> no key reloaded, keep`, (_ns, nw) => {
          nw.mergeQueue = nw.mergeQueue.slice(1);
        });
        pushNext(`merge.rewrite(${base}) -> storeRewrite(${rewrite}) ok`, (ns, nw) => {
          ns.visible = addUniqueSorted(ns.visible, rewrite);
          nw.rewrites.push(rewrite);
          nw.obsolete.push(base);
          nw.mergeQueue = nw.mergeQueue.slice(1);
        });
        pushNext(`merge.rewrite(${base}) -> no rows left, drop`, (_ns, nw) => {
          nw.obsolete.push(base);
          nw.mergeQueue = nw.mergeQueue.slice(1);
        });
        pushNext(
          `merge.rewrite(${base}) -> storeRewrite(${rewrite}) fails -> upload.abort()`,
          (ns, nw) => {
            if (variant === "skip-rewrite-abort") {
              ns.staged = addUniqueSorted(ns.staged, rewrite);
            }
            nw.rewrites.push(rewrite);
            mergeFailed(nw);
          },
        );
        pushNext(
          `merge.losers(${base}) read fails (I/O) -> conflictIfChanged -> commit fails`,
          (_ns, nw) => {
            mergeFailed(nw);
          },
        );
        break;
      }

      case "WRITE_LOCK": {
        if (state.stateLock !== null) {
          pushNext("commitState() -> storage.write() -> StateLocked", (_ns, nw) => {
            if (variant === "skip-locked-cleanup" || runKeys(nw).length === 0) {
              enterRollback(nw);
            } else {
              nw.deleteQueue = runKeys(nw);
              nw.deleteContext = "conflict";
              nw.pc = "CLEANUP_FILES";
            }
          });
        } else {
          pushNext("commitState() -> storage.write() acquire state lock", (ns, nw) => {
            ns.stateLock = nw.id;
            nw.pc = "WRITE_CAS";
          });
        }
        break;
      }

      case "WRITE_CAS": {
        const currentVersion = state.manifest === null ? null : state.manifest.version;
        const casMatches =
          variant === "unconditional-state-write" ? true : currentVersion === w.claimedVersion;
        const nextFiles = w.truncated
          ? w.pendingFiles.slice()
          : [
              ...w.claimedFiles.filter((key) => !w.obsolete.includes(key)),
              ...w.rewrites,
              ...w.pendingFiles,
            ];

        if (casMatches) {
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) ok -> manifest=[${nextFiles.join(", ")}]`,
            (ns, nw) => {
              applyManifestWrite(ns, nw, nextFiles);
              nw.intended = nextFiles;
              nw.pc = "WRITE_UNLOCK";
            },
          );
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) AmbiguousError (persisted!)`,
            (ns, nw) => {
              applyManifestWrite(ns, nw, nextFiles);
              nw.intended = nextFiles;
              ambiguousWrite(ns, nw, variant);
            },
          );
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) AmbiguousError (not persisted)`,
            (ns, nw) => {
              nw.intended = nextFiles;
              ambiguousWrite(ns, nw, variant);
            },
          );
        } else {
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) -> StateConflict (current=v${currentVersion ?? "null"})`,
            (ns, nw) => {
              ns.stateLock = null;
              if (variant === "skip-conflict-cleanup" || runKeys(nw).length === 0) {
                enterRollback(nw);
              } else {
                nw.deleteQueue = runKeys(nw);
                nw.deleteContext = "conflict";
                nw.pc = "CLEANUP_FILES";
              }
            },
          );
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) AmbiguousError (not persisted)`,
            (ns, nw) => {
              nw.intended = nextFiles;
              ambiguousWrite(ns, nw, variant);
            },
          );
        }
        break;
      }

      case "WRITE_UNLOCK": {
        pushNext("storage.write() release state lock", (ns, nw) => {
          ns.stateLock = null;
          if (
            variant === "write-state-before-complete" &&
            nw.completedCount < nw.pendingFiles.length
          ) {
            nw.pc = "COMMIT_COMPLETE_AFTER_WRITE";
          } else if (variant === "delete-old-before-state-write" && nw.truncated) {
            nw.pc = "CLEAN_LIST";
          } else {
            afterCommitDeletes(nw);
          }
        });
        break;
      }

      case "COMMIT_COMPLETE_AFTER_WRITE": {
        if (w.completedCount < w.pendingFiles.length) {
          const key = w.pendingFiles[w.completedCount];
          pushNext(`completeFiles() [LATE] -> upload.complete(${key}) ok`, (ns, nw) => {
            ns.staged = removeItem(ns.staged, key);
            ns.visible = addUniqueSorted(ns.visible, key);
            nw.completedCount += 1;
          });
        } else if (w.truncated && w.claimedFiles.length > 0) {
          pushNext("commitState() -> removeFiles(base.files)", (_ns, nw) => {
            nw.deleteQueue = nw.claimedFiles.slice();
            nw.deleteContext = "replace";
            nw.pc = "CLEANUP_FILES";
          });
        } else {
          pushNext("commit() finished", (_ns, nw) => {
            nw.pc = "COMMITTED";
          });
        }
        break;
      }

      case "RECOVER_READ": {
        pushNext("confirmWritten() -> loadState() fails -> keep files, commit fails", (_ns, nw) => {
          enterRollback(nw);
        });
        const committed = state.manifest === null ? [] : state.manifest.files;
        const ours = runKeys(w);
        const unlisted = ours.filter((key) => !committed.includes(key));
        const recover = (label, landed) =>
          pushNext(label, (_ns, nw) => {
            nw.deleteQueue = unlisted;
            nw.deleteContext = landed ? "recoverLanded" : "recoverFailed";
            nw.pc = "CLEANUP_FILES";
          });
        if (variant === "recover-deletes-all-run-keys") {
          const created = (w.intended ?? []).filter((key) => ours.includes(key));
          if (created.length > 0 && created.every((key) => committed.includes(key))) {
            recover("confirmWritten() [BROKEN] -> every new file listed, landed", true);
          } else if (created.length > 0) {
            pushNext(
              "confirmWritten() [BROKEN] -> not every new file listed, delete all runKeys",
              (_ns, nw) => {
                nw.deleteQueue = ours;
                nw.deleteContext = "recoverFailed";
                nw.pc = "CLEANUP_FILES";
              },
            );
          } else {
            pushNext("confirmWritten() [BROKEN] -> no new files, commit fails", (_ns, nw) => {
              enterRollback(nw);
            });
          }
          break;
        }
        if (ours.some((key) => committed.includes(key))) {
          recover("confirmWritten() -> state lists a new file, landed", true);
        } else if (state.manifest !== null && sameFiles(state.manifest.files, w.intended ?? [])) {
          recover("confirmWritten() -> same files and same state, landed", true);
          recover("confirmWritten() -> same files but another state, not landed", false);
        } else {
          recover("confirmWritten() -> state lists no new file, not landed", false);
        }
        break;
      }

      case "CLEAN_LIST": {
        pushNext("removeOrphans() -> storage.list() fails (logged & ignored)", (_ns, nw) => {
          nw.pc = "COMMITTED";
        });
        pushNext(
          "removeOrphans() -> storage.list(table/, _datatap/tmp/) older than minAgeMs",
          (ns, nw) => {
            const listed = [...ns.visible, ...ns.staged].filter((key) =>
              oldEnough(ns, key, variant),
            );
            if (variant === "cleanup-keeps-own-manifest") {
              const kept = nw.intended ?? [];
              nw.deleteQueue = listed.filter((key) => !kept.includes(key));
              nw.deleteContext = "orphan";
              nw.pc = "CLEANUP_FILES";
            } else {
              nw.listed = listed;
              nw.pc = "CLEAN_REREAD";
            }
          },
        );
        break;
      }

      case "CLEAN_REREAD": {
        pushNext("removeOrphans() -> loadState() fails (logged & ignored)", (_ns, nw) => {
          nw.listed = [];
          nw.pc = "COMMITTED";
        });
        pushNext(
          "removeOrphans() -> loadState() -> delete listed keys it does not list",
          (ns, nw) => {
            const kept = ns.manifest === null ? [] : ns.manifest.files;
            nw.deleteQueue = nw.listed.filter((key) => !kept.includes(key));
            nw.deleteContext = "orphan";
            nw.listed = [];
            nw.pc = "CLEANUP_FILES";
          },
        );
        break;
      }

      case "CLEANUP_FILES": {
        if (w.deleteQueue.length > 0) {
          const key = w.deleteQueue[0];
          const reason =
            w.deleteContext === "orphan"
              ? "orphaned file"
              : w.deleteContext === "recoverLanded" || w.deleteContext === "recoverFailed"
                ? "new file the re-read state does not list"
                : w.deleteContext === "replace"
                  ? "obsolete replace file"
                  : w.deleteContext === "replaceBeforeWrite"
                    ? "obsolete replace file BEFORE state write"
                    : w.deleteContext === "partialComplete"
                      ? "completed file after partial completeFiles() failure"
                      : "new file after StateConflict/StateLocked";
          pushNext(`removeFiles(${key}) [${reason}] ok`, (ns, nw) => {
            ns.visible = removeItem(ns.visible, key);
            ns.staged = nw.deleteContext === "orphan" ? removeItem(ns.staged, key) : ns.staged;
            nw.deleteQueue = nw.deleteQueue.slice(1);
          });
          pushNext(`removeFiles(${key}) [${reason}] fails (logged & ignored)`, (ns, nw) => {
            ns.deleteFailed = true;
            nw.deleteQueue = nw.deleteQueue.slice(1);
          });
        } else if (w.deleteContext === "replace") {
          pushNext("removeFiles(obsolete) finished -> removeOrphans()", (_ns, nw) => {
            nw.deleteContext = "none";
            nw.pc = "CLEAN_LIST";
          });
        } else if (w.deleteContext === "orphan") {
          pushNext("removeOrphans() finished", (_ns, nw) => {
            nw.deleteContext = "none";
            nw.pc = "COMMITTED";
          });
        } else if (w.deleteContext === "recoverLanded") {
          pushNext("confirmWritten() landed -> removeFiles(obsolete)", (_ns, nw) => {
            nw.deleteContext = "none";
            afterCommitDeletes(nw);
          });
        } else if (w.deleteContext === "replaceBeforeWrite") {
          pushNext("commitState() -> enter storage.write()", (_ns, nw) => {
            nw.deleteContext = "none";
            nw.pc = "WRITE_LOCK";
          });
        } else {
          pushNext("commit() failed -> engine calls rollback()", (_ns, nw) => {
            nw.deleteContext = "none";
            enterRollback(nw);
          });
        }
        break;
      }

      case "ROLLBACK": {
        if (w.abortQueue.length > 0) {
          const key = w.abortQueue[0];
          pushNext(`rollback() -> upload.abort(${key}) ok`, (ns, nw) => {
            ns.staged = removeItem(ns.staged, key);
            nw.abortQueue = nw.abortQueue.slice(1);
          });
          pushNext(`rollback() -> upload.abort(${key}) fails (logged & ignored)`, (ns, nw) => {
            ns.abortFailed = true;
            nw.abortQueue = nw.abortQueue.slice(1);
          });
        } else {
          pushNext("rollback() finished", (_ns, nw) => {
            nw.pc = "ABORTED";
          });
        }
        break;
      }
    }
  }

  return results;
};

const buildInitialConfigs = () => {
  const configs = [];
  const initialManifests = [
    { label: "fresh table (no state)", manifest: null, visible: [] },
    {
      label: "pre-existing v0:[old0]",
      manifest: { version: 0, files: ["old0"] },
      visible: ["old0"],
    },
  ];

  for (const init of initialManifests) {
    for (let i = 0; i < WORKLOADS.length; i += 1) {
      for (let j = i; j < WORKLOADS.length; j += 1) {
        const a = WORKLOADS[i];
        const b = WORKLOADS[j];
        configs.push({
          label: `${init.label}; w1=${a.mode}(${a.targetFiles}f), w2=${b.mode}(${b.targetFiles}f)`,
          initialState: {
            manifest:
              init.manifest === null
                ? null
                : { version: init.manifest.version, files: init.manifest.files.slice() },
            nextVersion: 1,
            visible: init.visible.slice(),
            staged: [],
            stateLock: null,
            ambiguousOccurred: false,
            deleteFailed: false,
            abortFailed: false,
            killOccurred: false,
            lostWriteViolation: null,
            writers: [
              {
                id: "w1",
                mode: a.mode,
                targetFiles: a.targetFiles,
                pc: "INIT",
                claimedVersion: undefined,
                claimedFiles: [],
                truncated: false,
                openFile: null,
                pendingFiles: [],
                completedCount: 0,
                deleteQueue: [],
                deleteContext: "none",
                abortQueue: [],
                mergeQueue: [],
                rewrites: [],
                obsolete: [],
                intended: null,
                listed: [],
              },
              {
                id: "w2",
                mode: b.mode,
                targetFiles: b.targetFiles,
                pc: "INIT",
                claimedVersion: undefined,
                claimedFiles: [],
                truncated: false,
                openFile: null,
                pendingFiles: [],
                completedCount: 0,
                deleteQueue: [],
                deleteContext: "none",
                abortQueue: [],
                mergeQueue: [],
                rewrites: [],
                obsolete: [],
                intended: null,
                listed: [],
              },
            ],
          },
        });
      }
    }
  }

  return configs;
};

const reconstructTrace = (nodes, idx) => {
  const steps = [];
  let cur = idx;
  while (cur !== -1) {
    const node = nodes[cur];
    if (node.action !== null) {
      steps.push({ action: node.action, state: node.state });
    }
    cur = node.parent;
  }
  steps.reverse();
  return steps;
};

const formatStateSummary = (s) => {
  const m = s.manifest === null ? "none" : `v${s.manifest.version}:[${s.manifest.files.join(",")}]`;
  return `manifest=${m} visible=[${s.visible.join(",")}] staged=[${s.staged.join(",")}] lock=${s.stateLock ?? "none"} w1=${s.writers[0].pc} w2=${s.writers[1].pc}`;
};

const checkVariant = (variant) => {
  const startMs = performance.now();
  const configs = buildInitialConfigs();
  let totalStates = 0;
  let totalTransitions = 0;
  let shortestFailure = null;

  for (const config of configs) {
    const visited = new Set();
    const nodes = [];
    const initKey = stateKey(config.initialState);
    visited.add(initKey);
    nodes.push({ state: config.initialState, parent: -1, action: null, depth: 0 });

    let head = 0;

    while (head < nodes.length) {
      const nodeIdx = head;
      head += 1;
      const node = nodes[nodeIdx];

      if (shortestFailure !== null && node.depth >= shortestFailure.trace.length) {
        break;
      }

      const violations = checkInvariants(node.state);
      if (violations.length > 0) {
        const trace = reconstructTrace(nodes, nodeIdx);
        if (shortestFailure === null || trace.length < shortestFailure.trace.length) {
          shortestFailure = {
            config: config.label,
            violations,
            trace,
            finalState: node.state,
          };
        }
        break;
      }

      const edges = nextTransitions(node.state, variant);
      totalTransitions += edges.length;

      for (const edge of edges) {
        const key = stateKey(edge.state);
        if (!visited.has(key)) {
          visited.add(key);
          nodes.push({
            state: edge.state,
            parent: nodeIdx,
            action: edge.action,
            depth: node.depth + 1,
          });
        }
      }
    }

    totalStates += visited.size;
  }

  const elapsedMs = Math.round(performance.now() - startMs);

  return {
    variant,
    passed: shortestFailure === null,
    configsChecked: configs.length,
    totalStates,
    totalTransitions,
    elapsedMs,
    failure: shortestFailure,
  };
};

const printResult = (res, showTrace = true) => {
  const status = res.passed ? "PASS" : "FAIL";
  console.log(
    `${status} [${res.variant}] configs=${res.configsChecked} states=${res.totalStates} transitions=${res.totalTransitions} time=${res.elapsedMs}ms`,
  );

  if (res.passed) {
    console.log(`  Invariants verified: ${INVARIANTS.join(", ")}`);
    return;
  }

  for (const v of res.failure.violations) {
    console.log(`  Violated: ${v.invariant} — ${v.detail}`);
  }
  console.log(`  Config:   ${res.failure.config}`);
  if (showTrace) {
    console.log(`  Shortest counterexample (${res.failure.trace.length} steps):`);
    res.failure.trace.forEach((step, idx) => {
      console.log(`    ${idx + 1}. ${step.action}`);
      console.log(`       -> ${formatStateSummary(step.state)}`);
    });
  }
};

const runVariantsParallel = async (entries) => {
  const cpus = availableParallelism();
  const workers = cpus <= 2 ? 1 : Math.min(cpus, entries.length);
  if (workers <= 1) {
    return entries.map(([name]) => checkVariant(name));
  }

  const results = new Array(entries.length);
  let nextIndex = 0;

  const runWorker = () =>
    new Promise((resolve, reject) => {
      const dispatch = () => {
        if (nextIndex >= entries.length) {
          resolve();
          return;
        }
        const index = nextIndex++;
        const [variant] = entries[index];
        const worker = new Worker(new URL(import.meta.url), { workerData: { variant } });
        worker.once("message", (res) => {
          results[index] = res;
        });
        worker.once("error", reject);
        worker.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`Worker for variant ${variant} exited with code ${code}`));
            return;
          }
          dispatch();
        });
      };
      dispatch();
    });

  await Promise.all(Array.from({ length: workers }, runWorker));
  return results;
};

const main = async () => {
  const args = process.argv.slice(2);

  if (args.includes("--list-variants")) {
    for (const [name, info] of Object.entries(VARIANTS)) {
      console.log(`${name} (expected: ${info.expectedFailure ?? "PASS"}): ${info.description}`);
    }
    process.exit(0);
  }

  if (args.includes("--verify-variants")) {
    const entries = Object.entries(VARIANTS);
    const results = await runVariantsParallel(entries);
    let allMatched = true;
    const summary = [];

    for (let i = 0; i < entries.length; i++) {
      const [name, info] = entries[i];
      const res = results[i];
      const primaryViolation = res.failure?.violations[0]?.invariant ?? null;
      const violatedSet = new Set(
        res.failure === null ? [] : res.failure.violations.map((v) => v.invariant),
      );
      const matched =
        info.expectedFailure === null
          ? res.passed
          : !res.passed && violatedSet.has(info.expectedFailure);

      if (!matched) {
        allMatched = false;
      }

      summary.push({
        variant: name,
        expected: info.expectedFailure ?? "PASS",
        actual: res.passed ? "PASS" : primaryViolation,
        matched,
        states: res.totalStates,
        transitions: res.totalTransitions,
        elapsedMs: res.elapsedMs,
        steps: res.failure === null ? 0 : res.failure.trace.length,
      });

      printResult(res, true);
      console.log("");
    }

    console.log("Variant proof summary:");
    for (const row of summary) {
      const mark = row.matched ? "OK" : "MISMATCH";
      const detail =
        row.expected === "PASS"
          ? `states=${row.states} transitions=${row.transitions}`
          : `caught ${row.expected} in ${row.steps} steps`;
      console.log(`  ${mark.padEnd(8)} ${row.variant.padEnd(32)} ${detail} (${row.elapsedMs}ms)`);
    }

    process.exit(allMatched ? 0 : 1);
  }

  const variantFlagIdx = args.indexOf("--variant");
  const variant = variantFlagIdx !== -1 ? args[variantFlagIdx + 1] : "baseline";

  if (!variant || !(variant in VARIANTS)) {
    console.error(
      `Unknown variant "${variant ?? ""}". Available: ${Object.keys(VARIANTS).join(", ")}`,
    );
    process.exit(2);
  }

  const res = checkVariant(variant);
  printResult(res, true);
  process.exit(res.passed ? 0 : 1);
};

if (!isMainThread) {
  parentPort.postMessage(checkVariant(workerData.variant));
} else {
  await main();
}
