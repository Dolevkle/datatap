#!/usr/bin/env node

const INVARIANTS = [
  "NoDanglingManifest",
  "NoInvisibleManifest",
  "NoLostCommittedWrite",
  "NoStrayAfterCleanAbortOrConflict",
];

const VARIANTS = {
  baseline: {
    description:
      "Faithful model of packages/filesystem/src/filesystem.ts (claim, truncate, insert/closeFile/openFile, completeFiles + partial-failure cleanup, conditional storage.write + conflict/lock cleanup, post-replace delete, rollback, SIGKILL).",
    expectedFailure: null,
  },
  "delete-on-ambiguous-write": {
    description:
      "Broken variant: commitState deletes newKeys on ANY storage.write error instead of only StateConflict and StateLocked.",
    expectedFailure: "NoDanglingManifest",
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
    description:
      "Broken variant: commitState omits the ifVersion CAS check on storage.write.",
    expectedFailure: "NoLostCommittedWrite",
  },
  "skip-conflict-cleanup": {
    description:
      "Broken variant: commitState omits removeFiles(newKeys) on StateConflict.",
    expectedFailure: "NoStrayAfterCleanAbortOrConflict",
  },
  "skip-locked-cleanup": {
    description:
      "Broken variant: commitState omits removeFiles(newKeys) on StateLocked.",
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
});

const cloneState = (s) => ({
  manifest:
    s.manifest === null
      ? null
      : { version: s.manifest.version, files: s.manifest.files.slice() },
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
  if (arr.includes(item)) return arr;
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
  `${w.pc}|${w.claimedVersion === undefined ? "u" : w.claimedVersion === null ? "n" : w.claimedVersion}|${w.claimedFiles.join(",")}|${w.truncated ? 1 : 0}|${w.openFile ?? ""}|${w.pendingFiles.join(",")}|${w.completedCount}|${w.deleteQueue.join(",")}|${w.deleteContext}|${w.abortQueue.join(",")}`;

const stateKey = (s) => {
  const m =
    s.manifest === null ? "null" : `${s.manifest.version}:${s.manifest.files.join(",")}`;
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

  const allCleanlyTerminated = s.writers.every(
    (w) => w.pc === "COMMITTED" || w.pc === "ABORTED",
  );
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
    const dropped = prev.files.filter((k) => !nextSet.has(k));
    if (dropped.length > 0) {
      nextState.lostWriteViolation = `${w.id} (append) dropped previously committed file(s) [${dropped.join(", ")}].`;
    }
  }

  const assignedVersion = nextState.nextVersion;
  nextState.nextVersion += 1;
  nextState.manifest = { version: assignedVersion, files: nextFiles };
};

const isTerminal = (pc) => pc === "COMMITTED" || pc === "ABORTED" || pc === "KILLED";

const nextTransitions = (state, variant) => {
  const results = [];

  for (let wi = 0; wi < 2; wi += 1) {
    const w = state.writers[wi];
    if (isTerminal(w.pc)) continue;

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
            nw.pc =
              variant === "write-state-before-complete" ? "WRITE_LOCK" : "COMMIT_COMPLETE";
          });
          pushNext(`commit() -> completeFiles() -> closeFile(${closing}) fails`, (_ns, nw) => {
            nw.openFile = null;
            nw.pendingFiles.push(closing);
            enterRollback(nw);
          });
        } else {
          pushNext("commit() -> completeFiles() [0 files]", (_ns, nw) => {
            nw.pc =
              variant === "write-state-before-complete" ? "WRITE_LOCK" : "COMMIT_COMPLETE";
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
        } else {
          pushNext("commit() -> commitState()", (_ns, nw) => {
            nw.pc = "WRITE_LOCK";
          });
        }
        break;
      }

      case "WRITE_LOCK": {
        if (state.stateLock !== null) {
          pushNext("commitState() -> storage.write() -> StateLocked", (_ns, nw) => {
            if (variant === "skip-locked-cleanup" || nw.pendingFiles.length === 0) {
              enterRollback(nw);
            } else {
              nw.deleteQueue = nw.pendingFiles.slice();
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
          : [...w.claimedFiles, ...w.pendingFiles];

        if (casMatches) {
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) ok -> manifest=[${nextFiles.join(", ")}]`,
            (ns, nw) => {
              applyManifestWrite(ns, nw, nextFiles);
              nw.pc = "WRITE_UNLOCK";
            },
          );
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) AmbiguousError (persisted!)`,
            (ns, nw) => {
              applyManifestWrite(ns, nw, nextFiles);
              ns.stateLock = null;
              ns.ambiguousOccurred = true;
              if (variant === "delete-on-ambiguous-write" && nw.pendingFiles.length > 0) {
                nw.deleteQueue = nw.pendingFiles.slice();
                nw.deleteContext = "conflict";
                nw.pc = "CLEANUP_FILES";
              } else {
                enterRollback(nw);
              }
            },
          );
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) AmbiguousError (not persisted)`,
            (ns, nw) => {
              ns.stateLock = null;
              ns.ambiguousOccurred = true;
              if (variant === "delete-on-ambiguous-write" && nw.pendingFiles.length > 0) {
                nw.deleteQueue = nw.pendingFiles.slice();
                nw.deleteContext = "conflict";
                nw.pc = "CLEANUP_FILES";
              } else {
                enterRollback(nw);
              }
            },
          );
        } else {
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) -> StateConflict (current=v${currentVersion ?? "null"})`,
            (ns, nw) => {
              ns.stateLock = null;
              if (variant === "skip-conflict-cleanup" || nw.pendingFiles.length === 0) {
                enterRollback(nw);
              } else {
                nw.deleteQueue = nw.pendingFiles.slice();
                nw.deleteContext = "conflict";
                nw.pc = "CLEANUP_FILES";
              }
            },
          );
          pushNext(
            `storage.write(ifVersion=${w.claimedVersion ?? "null"}) AmbiguousError (not persisted)`,
            (ns, nw) => {
              ns.stateLock = null;
              ns.ambiguousOccurred = true;
              if (variant === "delete-on-ambiguous-write" && nw.pendingFiles.length > 0) {
                nw.deleteQueue = nw.pendingFiles.slice();
                nw.deleteContext = "conflict";
                nw.pc = "CLEANUP_FILES";
              } else {
                enterRollback(nw);
              }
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
          } else if (
            nw.truncated &&
            nw.claimedFiles.length > 0 &&
            variant !== "delete-old-before-state-write"
          ) {
            nw.deleteQueue = nw.claimedFiles.slice();
            nw.deleteContext = "replace";
            nw.pc = "CLEANUP_FILES";
          } else {
            nw.pc = "COMMITTED";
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

      case "CLEANUP_FILES": {
        if (w.deleteQueue.length > 0) {
          const key = w.deleteQueue[0];
          const reason =
            w.deleteContext === "replace"
              ? "obsolete replace file"
              : w.deleteContext === "replaceBeforeWrite"
                ? "obsolete replace file BEFORE state write"
                : w.deleteContext === "partialComplete"
                  ? "completed file after partial completeFiles() failure"
                  : "new file after StateConflict/StateLocked";
          pushNext(`removeFiles(${key}) [${reason}] ok`, (ns, nw) => {
            ns.visible = removeItem(ns.visible, key);
            nw.deleteQueue = nw.deleteQueue.slice(1);
          });
          pushNext(`removeFiles(${key}) [${reason}] fails (logged & ignored)`, (ns, nw) => {
            ns.deleteFailed = true;
            nw.deleteQueue = nw.deleteQueue.slice(1);
          });
        } else if (w.deleteContext === "replace") {
          pushNext("commitState() finished", (_ns, nw) => {
            nw.deleteContext = "none";
            nw.pc = "COMMITTED";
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
  const m =
    s.manifest === null
      ? "none"
      : `v${s.manifest.version}:[${s.manifest.files.join(",")}]`;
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

const main = () => {
  const args = process.argv.slice(2);

  if (args.includes("--list-variants")) {
    for (const [name, info] of Object.entries(VARIANTS)) {
      console.log(
        `${name} (expected: ${info.expectedFailure ?? "PASS"}): ${info.description}`,
      );
    }
    process.exit(0);
  }

  if (args.includes("--verify-variants")) {
    let allMatched = true;
    const summary = [];

    for (const [name, info] of Object.entries(VARIANTS)) {
      const res = checkVariant(name);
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

main();
