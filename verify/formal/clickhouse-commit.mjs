#!/usr/bin/env node

import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

// Explicit-state BFS model of packages/clickhouse/src/protocol.ts (the code is the truth, not the
// design sketch). One transition is one ClickHouse statement. Faults: a writer crashes before any
// statement, the commit's marker CREATE TABLE has an ambiguous outcome (lands now, lands later,
// never lands), a MOVE or REPLACE PARTITION statement fails without effect, and the DROP of a
// commit's applied stage fails without effect (dropQuietly: the stage stays, the commit succeeds).

const INVARIANTS = [
  "NoUncommittedRowInTarget",
  "NoDuplicateRow",
  "SuccessImpliesCommitted",
  "ConflictImpliesNotCommitted",
  "QuiescentTargetEqualsChain",
];

// Each fault happens at most once per run: one writer crash, one ambiguous commit, one failed move,
// one failed drop of an applied stage.
// protocol.ts retries a failed apply 8 times. A configuration retries once or not at all, so that
// both a retried apply (the failed move is tried again and lands) and an exhausted apply
// (CommitNotApplied) are reachable with one failed move.

const VARIANTS = {
  baseline: {
    description:
      "Faithful model of protocol.ts: claim lists markers and stages once, then settles (apply the newest marker's pending stage and drop it, drop every listed stage at or below the newest marker, drop older markers); stage and insert touch only the stage; commit is marker CREATE TABLE (code 57 is a definite loss, any other error is ambiguous and keeps the stage), list again, apply, drop the stage (a failed drop leaves it and still succeeds); rollback after a commit attempt is a no-op; a commit without a stage writes no pending.",
    expectedFailure: null,
  },
  "skip-verify": {
    description:
      "Broken variant: commit does not list markers again after its CAS, so a writer whose CAS landed in a collected, older slot goes on to apply its stage.",
    expectedFailure: "NoUncommittedRowInTarget",
  },
  "drop-stage-after-ambiguous-cas": {
    description:
      "Broken variant: a commit whose marker CREATE TABLE had an ambiguous outcome drops its own stage. The marker may still land and then names a stage that is gone.",
    expectedFailure: "QuiescentTargetEqualsChain",
  },
  "settle-drops-stages-above-latest": {
    description:
      "Broken variant: settle drops every listed stage, including the stage of a writer that has claimed the same version and has not committed yet.",
    expectedFailure: "QuiescentTargetEqualsChain",
  },
  "apply-before-cas": {
    description:
      "Broken variant: the writer moves its rows into the target first and records the marker afterwards (data first, then state).",
    expectedFailure: "NoUncommittedRowInTarget",
  },
  "copy-instead-of-move": {
    description:
      "Broken variant: apply copies the stage into the target and leaves the stage in place, so an apply that runs twice duplicates the rows.",
    expectedFailure: "NoDuplicateRow",
  },
  "commit-sweeps-stages-above-own": {
    description:
      "Broken variant: after its commit a writer drops every other listed stage, including the stage of a writer that has claimed the version this commit just created.",
    expectedFailure: "QuiescentTargetEqualsChain",
  },
  "verify-conflict-is-definite": {
    description:
      "Broken variant: the StateConflict that commit raises after its verify step is reported as a definite conflict, although a later run may already have applied this writer's recorded commit.",
    expectedFailure: "ConflictImpliesNotCommitted",
  },
  "ambiguous-reported-as-success": {
    description:
      "Broken variant: a commit whose marker CREATE TABLE had an ambiguous outcome reports success, although the marker may never land.",
    expectedFailure: "SuccessImpliesCommitted",
  },
  "rollback-drops-stage-after-record": {
    description:
      "Broken variant: when the apply of a recorded commit runs out of retries (CommitNotApplied), rollback drops the stage, so the recorded commit has no rows to move.",
    expectedFailure: "QuiescentTargetEqualsChain",
  },
};

const CONFIGS = [
  {
    label: "w0 append,append; w1 replace; w2 append; a writer may crash",
    writers: [["append", "append"], ["replace"], ["append"]],
    retries: 0,
    faults: { crash: 1, ambiguous: 0, move: 0, drop: 0 },
  },
  {
    label: "w0 replace,append; w1 append; w2 replace; a commit may be ambiguous",
    writers: [["replace", "append"], ["append"], ["replace"]],
    retries: 0,
    faults: { crash: 0, ambiguous: 1, move: 0, drop: 0 },
  },
  {
    label: "w0 append,noop; w1 replace; w2 append; a commit may be ambiguous and a writer may crash",
    writers: [["append", "noop"], ["replace"], ["append"]],
    retries: 0,
    faults: { crash: 1, ambiguous: 1, move: 0, drop: 0 },
  },
  {
    label: "w0 append; w1 replace; w2 append; a move may fail and is retried",
    writers: [["append"], ["replace"], ["append"]],
    retries: 1,
    faults: { crash: 0, ambiguous: 0, move: 1, drop: 0 },
  },
  {
    label: "w0 append; w1 replace; w2 append; a move may fail and is not retried",
    writers: [["append"], ["replace"], ["append"]],
    retries: 0,
    faults: { crash: 0, ambiguous: 0, move: 1, drop: 0 },
  },
  {
    label: "w0 replace,append; w1 append; w2 replace; a commit's stage drop may fail after apply",
    writers: [["replace", "append"], ["append"], ["replace"]],
    retries: 0,
    faults: { crash: 0, ambiguous: 0, move: 0, drop: 1 },
  },
];

const LIMITS = {
  "superseded-report-although-committed":
    "a writer reports StateConflict from its verify step although its marker is part of the committed chain (a later run built on it and applied it)",
};

const initial = ({ writers, retries, faults }) => ({
  m: {},
  g: {},
  x: null,
  chain: [],
  limbo: [],
  faults,
  retries,
  w: writers.map((wl, i) => ({
    i,
    wl,
    round: 0,
    pc: "claim",
    out: [],
  })),
});

const clone = (value) => JSON.parse(JSON.stringify(value));

const maxVersion = (s) => Math.max(0, ...Object.keys(s.m).map(Number));
const exists = (s, stage) => s.g[stage] !== undefined;
const idOf = (w) => `w${w.i}r${w.round}`;
const stageOf = (w) => `s${idOf(w)}`;

const foldChain = (chain) =>
  chain.reduce((rows, entry) => (entry.t ? [...entry.rows] : [...rows, ...entry.rows]), []);

const sameRows = (left, right) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

const applyRows = (s, stage, truncate, variant) => {
  const staged = s.g[stage];

  if (truncate) {
    s.x = [...staged.r];
  } else {
    s.x = [...(s.x ?? []), ...staged.r];

    if (variant !== "copy-instead-of-move") {
      staged.r = [];
    }
  }
};

const land = (s, version, request) => {
  if (s.m[version] !== undefined) {
    return false;
  }

  const real = version > maxVersion(s);

  s.m[version] = { s: request.stage, t: request.t };

  if (real) {
    s.chain.push({ id: request.id, rows: request.rows, t: request.t });
  }

  return true;
};

const die = (w) => {
  w.pc = "dead";

  for (const field of ["base", "todo", "ap", "rows", "ins", "tr", "then", "sweep"]) {
    delete w[field];
  }
};

const finish = (w, kind) => {
  w.out.push({ id: idOf(w), kind });
  w.round += 1;
  w.pc = w.round < w.wl.length ? "claim" : "done";

  for (const field of ["base", "todo", "ap", "rows", "ins", "tr", "then", "sweep"]) {
    delete w[field];
  }
};

const startWorkload = (w) => {
  w.rows = [];
  w.ins = 0;
  w.tr = false;
  w.pc = w.wl[w.round] === "noop" ? "cas" : "stage";
};

const advanceSettle = (w, retries) => {
  const job = w.todo[0];

  if (job === undefined) {
    startWorkload(w);
  } else if (job.op === "apply") {
    w.todo.shift();
    w.ap = { stage: job.stage, t: job.t, ctx: "settle", left: retries };
    w.pc = "ap-create";
  } else {
    w.pc = "settle";
  }
};

const afterInserts = (w, variant, retries) => {
  if (variant === "apply-before-cas") {
    w.ap = { stage: stageOf(w), t: w.tr, ctx: "early", left: retries };
    w.pc = "ap-create";
  } else {
    w.pc = "cas";
  }
};

const dropThen = (w, kind) => {
  w.then = kind;
  w.pc = "drop-then";
};

const applyFailed = (w, variant) => {
  if (w.ap.ctx === "commit") {
    if (variant === "rollback-drops-stage-after-record") {
      dropThen(w, "failed-recorded");
    } else {
      finish(w, "failed-recorded");
    }
  } else if (w.ap.ctx === "early") {
    w.pc = "rollback";
  } else {
    finish(w, "failed");
  }
};

const steps = (s, variant) => {
  const next = [];
  const push = (label, mutate) => {
    const copy = clone(s);

    mutate(copy);
    next.push([label, copy]);
  };

  s.limbo.forEach((request, index) => {
    push("limbo: the delayed marker CREATE TABLE lands", (c) => {
      c.limbo.splice(index, 1);
      land(c, request.v, request);
    });
    push("limbo: the delayed marker CREATE TABLE never lands", (c) => {
      c.limbo.splice(index, 1);
    });
  });

  for (const w of s.w) {
    if (w.pc === "done" || w.pc === "dead") {
      continue;
    }

    const me = (c) => c.w[w.i];
    const tag = `w${w.i}r${w.round}`;

    if (s.faults.crash > 0) {
      push(`${tag} crashes before ${w.pc}`, (c) => {
        c.faults.crash -= 1;
        die(me(c));
      });
    }

    if (w.pc === "claim") {
      push(`${tag} claim: list markers and stages`, (c) => {
        const m = me(c);
        const versions = Object.keys(c.m).map(Number);

        if (versions.length === 0) {
          m.base = 0;
          m.todo = [];
          advanceSettle(m, c.retries);
          return;
        }

        const latest = Math.max(...versions);
        const listed = Object.entries(c.g).map(([name, g]) => ({ name, v: g.v }));
        const pending = c.m[latest];

        m.base = latest;
        m.todo = [];

        if (pending.s !== null && listed.some((entry) => entry.name === pending.s)) {
          m.todo.push({ op: "apply", stage: pending.s, t: pending.t });
        }

        for (const entry of listed) {
          if (variant === "settle-drops-stages-above-latest" || entry.v <= latest) {
            m.todo.push({ op: "dropStage", name: entry.name });
          }
        }

        for (const version of versions) {
          if (version < latest) {
            m.todo.push({ op: "dropMarker", v: version });
          }
        }

        advanceSettle(m, c.retries);
      });
    } else if (w.pc === "settle") {
      push(`${tag} settle: ${w.todo[0].op} ${w.todo[0].name ?? `marker ${w.todo[0].v}`}`, (c) => {
        const m = me(c);
        const job = m.todo.shift();

        if (job.op === "dropStage") {
          delete c.g[job.name];
        } else {
          delete c.m[job.v];
        }

        advanceSettle(m, c.retries);
      });
    } else if (w.pc === "stage") {
      push(`${tag} CREATE TABLE stage`, (c) => {
        const m = me(c);

        if (m.base > 0 && c.x === null) {
          finish(m, "failed");
          return;
        }

        c.g[stageOf(m)] = { v: m.base + 1, r: [] };
        m.pc = m.wl[m.round] === "replace" ? "trunc" : "ins";
      });
    } else if (w.pc === "trunc") {
      push(`${tag} TRUNCATE TABLE stage`, (c) => {
        const m = me(c);

        if (!exists(c, stageOf(m))) {
          m.pc = "rollback";
          return;
        }

        c.g[stageOf(m)].r = [];
        m.tr = true;
        m.pc = "ins";
      });
    } else if (w.pc === "ins") {
      push(`${tag} INSERT INTO stage`, (c) => {
        const m = me(c);

        if (!exists(c, stageOf(m))) {
          m.pc = "rollback";
          return;
        }

        const row = `r${idOf(m)}k${m.ins}`;

        c.g[stageOf(m)].r.push(row);
        m.rows.push(row);
        m.ins += 1;

        if (m.ins === 1) {
          afterInserts(m, variant, c.retries);
        }
      });
    } else if (w.pc === "rollback") {
      push(`${tag} rollback: DROP TABLE stage`, (c) => {
        const m = me(c);

        delete c.g[stageOf(m)];
        finish(m, "failed");
      });
    } else if (w.pc === "cas") {
      const version = w.base + 1;
      const hasStage = w.wl[w.round] !== "noop";
      const request = (c, m) => ({
        v: version,
        id: idOf(m),
        stage: hasStage ? stageOf(m) : null,
        t: hasStage && m.tr,
        rows: [...m.rows],
      });
      const ambiguousEnd = (m) => {
        if (variant === "ambiguous-reported-as-success") {
          finish(m, "success");
        } else if (variant === "drop-stage-after-ambiguous-cas" && hasStage) {
          dropThen(m, "ambiguous");
        } else {
          finish(m, "ambiguous");
        }
      };

      push(`${tag} CAS: CREATE TABLE marker v${version}`, (c) => {
        const m = me(c);

        if (!land(c, version, request(c, m))) {
          if (hasStage) {
            dropThen(m, "conflict");
          } else {
            finish(m, "conflict");
          }

          return;
        }

        if (variant === "skip-verify") {
          m.ap = { stage: stageOf(m), t: m.tr, ctx: "commit", left: c.retries };
          m.sweep = [];
          m.pc = hasStage ? "ap-create" : "sweep";
        } else {
          m.pc = "verify";
        }
      });

      if (s.faults.ambiguous > 0) {
        push(`${tag} CAS v${version}: ambiguous, lands now`, (c) => {
          const m = me(c);

          c.faults.ambiguous -= 1;
          land(c, version, request(c, m));
          ambiguousEnd(m);
        });
        push(`${tag} CAS v${version}: ambiguous, lands later`, (c) => {
          const m = me(c);

          c.faults.ambiguous -= 1;
          c.limbo.push(request(c, m));
          ambiguousEnd(m);
        });
        push(`${tag} CAS v${version}: ambiguous, never lands`, (c) => {
          c.faults.ambiguous -= 1;
          ambiguousEnd(me(c));
        });
      }
    } else if (w.pc === "verify") {
      push(`${tag} verify: list markers`, (c) => {
        const m = me(c);
        const hasStage = m.wl[m.round] !== "noop";

        m.sweep = Object.entries(c.g)
          .filter(
            ([name, g]) =>
              name !== stageOf(m) &&
              (variant === "commit-sweeps-stages-above-own" || g.v <= m.base + 1),
          )
          .map(([name]) => name);

        if (maxVersion(c) > m.base + 1) {
          const kind = variant === "verify-conflict-is-definite" ? "conflict" : "superseded";

          if (hasStage) {
            dropThen(m, kind);
          } else {
            finish(m, kind);
          }
        } else if (!hasStage) {
          m.pc = "sweep";
        } else if (variant === "apply-before-cas") {
          m.ap = { stage: stageOf(m), t: m.tr, ctx: "commit", left: 0 };
          m.pc = "ap-drop";
        } else {
          m.ap = { stage: stageOf(m), t: m.tr, ctx: "commit", left: c.retries };
          m.pc = "ap-create";
        }
      });
    } else if (w.pc === "sweep") {
      const doomed = w.sweep[0];

      push(doomed === undefined ? `${tag} reports success` : `${tag} DROP TABLE ${doomed}`, (c) => {
        const m = me(c);

        if (doomed === undefined) {
          finish(m, "success");
        } else {
          m.sweep.shift();
          delete c.g[doomed];
        }
      });
    } else if (w.pc === "drop-then") {
      push(`${tag} DROP TABLE stage, then ${w.then}`, (c) => {
        const m = me(c);

        delete c.g[stageOf(m)];
        finish(m, m.then);
      });
    } else if (w.pc === "ap-create") {
      push(`${tag} apply: CREATE TABLE IF NOT EXISTS target AS stage`, (c) => {
        const m = me(c);

        if (!exists(c, m.ap.stage)) {
          m.pc = "ap-err";
          return;
        }

        c.x ??= [];
        m.pc = "ap-move";
      });
    } else if (w.pc === "ap-move") {
      const verb = w.ap.t ? "REPLACE PARTITION" : "MOVE PARTITION";

      push(`${tag} apply: ${verb}`, (c) => {
        const m = me(c);

        if (!exists(c, m.ap.stage)) {
          m.pc = "ap-err";
          return;
        }

        applyRows(c, m.ap.stage, m.ap.t, variant);
        m.pc = m.ap.ctx === "early" ? "cas" : "ap-drop";
      });

      if (s.faults.move > 0) {
        push(`${tag} apply: ${verb} fails without effect`, (c) => {
          c.faults.move -= 1;
          me(c).pc = "ap-err";
        });
      }
    } else if (w.pc === "ap-err") {
      push(`${tag} apply: is the stage still pending?`, (c) => {
        const m = me(c);
        const stage = c.g[m.ap.stage];
        const open = stage !== undefined && (m.ap.t || stage.r.length > 0);

        if (!open) {
          m.pc = m.ap.ctx === "early" ? "cas" : "ap-drop";
        } else if (m.ap.left > 0) {
          m.ap.left -= 1;
          m.pc = "ap-create";
        } else {
          applyFailed(m, variant);
        }
      });
    } else if (w.pc === "ap-drop") {
      push(`${tag} DROP TABLE ${w.ap.stage}`, (c) => {
        const m = me(c);

        delete c.g[m.ap.stage];

        if (m.ap.ctx === "commit") {
          delete m.ap;
          m.pc = "sweep";
        } else {
          delete m.ap;
          advanceSettle(m, c.retries);
        }
      });

      if (w.ap.ctx === "commit" && s.faults.drop > 0) {
        push(`${tag} DROP TABLE ${w.ap.stage} fails without effect`, (c) => {
          const m = me(c);

          c.faults.drop -= 1;
          delete m.ap;
          m.pc = "sweep";
        });
      }
    }
  }

  return next;
};

const settleOnce = (s, variant) => {
  const c = clone(s);
  const versions = Object.keys(c.m).map(Number);

  if (versions.length === 0) {
    return [];
  }

  const pending = c.m[Math.max(...versions)];

  if (pending.s !== null && exists(c, pending.s)) {
    c.x ??= [];
    applyRows(c, pending.s, pending.t, variant);
  }

  return c.x ?? [];
};

const violations = (s, variant) => {
  const found = [];
  const allowed = new Set(s.chain.flatMap((entry) => entry.rows));
  const seen = new Set();

  for (const row of s.x ?? []) {
    if (!allowed.has(row)) {
      found.push({
        invariant: "NoUncommittedRowInTarget",
        detail: `row ${row} is in the target and no committed marker owns it`,
      });
    }

    if (seen.has(row)) {
      found.push({ invariant: "NoDuplicateRow", detail: `row ${row} is in the target twice` });
    }

    seen.add(row);
  }

  const committed = new Set(s.chain.map((entry) => entry.id));

  for (const w of s.w) {
    for (const { id, kind } of w.out) {
      if (kind === "success" && !committed.has(id)) {
        found.push({
          invariant: "SuccessImpliesCommitted",
          detail: `${id} reported success and no committed marker is its own`,
        });
      }

      if (kind === "conflict" && committed.has(id)) {
        found.push({
          invariant: "ConflictImpliesNotCommitted",
          detail: `${id} reported a definite conflict (code 57) and its commit counted`,
        });
      }
    }
  }

  const quiescent = s.limbo.length === 0 && s.w.every((w) => w.pc === "done" || w.pc === "dead");

  if (quiescent) {
    const healed = settleOnce(s, variant);
    const expected = foldChain(s.chain);

    if (!sameRows(healed, expected)) {
      found.push({
        invariant: "QuiescentTargetEqualsChain",
        detail: `after one more claim the target holds [${healed.join(",")}] and the committed chain folds to [${expected.join(",")}]`,
      });
    }
  }

  return found;
};

const observesLimit = (s) => {
  const committed = new Set(s.chain.map((entry) => entry.id));

  return s.w.some((w) => w.out.some(({ id, kind }) => kind === "superseded" && committed.has(id)));
};

const canonical = (s) => {
  const stages = Object.keys(s.g)
    .sort()
    .map((name) => [name, s.g[name]]);

  return JSON.stringify([s.m, stages, s.x, s.chain, s.limbo, s.faults, s.w, s.retries]);
};

const hashOf = (text) => createHash("md5").update(text).digest("base64");

const summary = (s) => {
  const markers = Object.keys(s.m)
    .map((v) => `v${v}${s.m[v].s === null ? "" : `(${s.m[v].t ? "replace " : ""}${s.m[v].s})`}`)
    .join(" ");

  return `markers=[${markers}] stages=[${Object.keys(s.g).join(" ")}] target=${s.x === null ? "absent" : `[${s.x.join(",")}]`} limbo=${s.limbo.length} ${s.w.map((w) => `w${w.i}:${w.pc}`).join(" ")}`;
};

const replay = (config, labels, variant) => {
  let state = initial(config);

  return labels.map((label) => {
    const found = steps(state, variant).find(([candidate]) => candidate === label);

    state = found[1];

    return { action: label, state };
  });
};

const checkVariant = (variant) => {
  const startMs = performance.now();
  let totalStates = 0;
  let totalTransitions = 0;
  let failure = null;
  const limits = {};

  for (const config of CONFIGS) {
    const start = initial(config);
    const index = new Map([[hashOf(canonical(start)), 0]]);
    const parents = [-1];
    const labels = [null];
    let frontier = [{ state: start, node: 0 }];
    let depth = 0;

    while (frontier.length > 0 && failure === null) {
      const upcoming = [];

      for (const { state, node } of frontier) {
        for (const [label, after] of steps(state, variant)) {
          totalTransitions += 1;

          const key = hashOf(canonical(after));

          if (index.has(key)) {
            continue;
          }

          const id = parents.length;

          index.set(key, id);
          parents.push(node);
          labels.push(label);

          const path = () => {
            const trail = [];

            for (let at = id; at > 0; at = parents[at]) {
              trail.unshift(labels[at]);
            }

            return trail;
          };
          const broken = violations(after, variant);

          if (broken.length > 0 && failure === null) {
            failure = { config, violations: broken, trail: path(), depth: depth + 1 };
          }

          if (variant === "baseline" && limits.superseded === undefined && observesLimit(after)) {
            limits.superseded = { config, trail: path() };
          }

          upcoming.push({ state: after, node: id });
        }
      }

      frontier = upcoming;
      depth += 1;
    }

    totalStates += index.size;

    if (failure !== null) {
      break;
    }
  }

  return {
    variant,
    passed: failure === null,
    configsChecked: CONFIGS.length,
    totalStates,
    totalTransitions,
    elapsedMs: Math.round(performance.now() - startMs),
    failure,
    limits,
  };
};

const printTrail = (config, trail, variant) => {
  console.log(`  Config:   ${config.label}`);
  console.log(`  Shortest counterexample (${trail.length} steps):`);
  replay(config, trail, variant).forEach((step, at) => {
    console.log(`    ${at + 1}. ${step.action}`);
    console.log(`       -> ${summary(step.state)}`);
  });
};

const printResult = (result) => {
  const status = result.passed ? "PASS" : "FAIL";

  console.log(
    `${status} [${result.variant}] configs=${result.configsChecked} states=${result.totalStates} transitions=${result.totalTransitions} time=${result.elapsedMs}ms`,
  );

  if (result.passed) {
    console.log(`  Invariants verified: ${INVARIANTS.join(", ")}`);

    const reached = result.limits.superseded;

    if (reached !== undefined) {
      console.log(`  Known limit reached: ${LIMITS["superseded-report-although-committed"]}`);
      printTrail(reached.config, reached.trail, result.variant);
    }

    return;
  }

  for (const found of result.failure.violations) {
    console.log(`  Violated: ${found.invariant} - ${found.detail}`);
  }

  printTrail(result.failure.config, result.failure.trail, result.variant);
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

        worker.once("message", (result) => {
          results[index] = result;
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
    const table = [];

    entries.forEach(([name, info], at) => {
      const result = results[at];
      const violated = new Set(
        result.failure === null ? [] : result.failure.violations.map((found) => found.invariant),
      );
      const matched =
        info.expectedFailure === null
          ? result.passed
          : !result.passed && violated.has(info.expectedFailure);

      allMatched &&= matched;
      table.push({ name, info, result, matched, violated: [...violated] });
      printResult(result);
      console.log("");
    });

    console.log("Variant proof summary:");

    for (const { name, info, result, matched, violated } of table) {
      const mark = matched ? "OK" : "MISMATCH";
      const detail =
        info.expectedFailure === null
          ? `states=${result.totalStates} transitions=${result.totalTransitions}`
          : result.passed
            ? `expected ${info.expectedFailure}, but every invariant held in ${result.totalStates} states`
            : `caught ${violated.join("+")} in ${result.failure.trail.length} steps (expected ${info.expectedFailure})`;

      console.log(`  ${mark.padEnd(8)} ${name.padEnd(36)} ${detail} (${result.elapsedMs}ms)`);
    }

    process.exit(allMatched ? 0 : 1);
  }

  const flag = args.indexOf("--variant");
  const variant = flag === -1 ? "baseline" : args[flag + 1];

  if (variant === undefined || !(variant in VARIANTS)) {
    console.error(
      `Unknown variant "${variant ?? ""}". Available: ${Object.keys(VARIANTS).join(", ")}`,
    );
    process.exit(2);
  }

  const result = checkVariant(variant);

  printResult(result);
  process.exit(result.passed ? 0 : 1);
};

if (!isMainThread) {
  parentPort.postMessage(checkVariant(workerData.variant));
} else {
  await main();
}
