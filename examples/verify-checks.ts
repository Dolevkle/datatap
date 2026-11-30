import { parseRun } from "./verify-report.ts";
import type { Incremental, Snapshot } from "./verify-report.ts";

export interface Evidence {
  readonly destination: "sqlite" | "postgres";
  readonly snapshot: Snapshot;
  readonly log: (name: string) => ReadonlyArray<string>;
}

interface CheckResult {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: string;
  readonly actual: string;
}

type RunReport = ReturnType<typeof parseRun>;

const START = "2026-01-01T00:00:00.000Z";
const FIRST_CURSOR: Incremental = {
  cursor: "updated_at",
  lastValue: "2026-01-01T02:04:00.000Z",
  boundary: ["[249]", "[250]"],
};
const TOUCHED_CURSOR: Incremental = {
  cursor: "updated_at",
  lastValue: "2026-06-01T00:03:00.000Z",
  boundary: ["[3]"],
};
const CUSTOMER_COLUMNS = [
  "_datatap_load_id:text",
  "id:bigint:pk",
  "name:text",
  "address__city:text",
  "address__zip:text",
];
const ORDER_COLUMNS = [
  "_datatap_load_id:text",
  "id:bigint:pk",
  "customer_id:bigint",
  "status:text",
  "total_cents:bigint",
  "items:json",
  "updated_at:timestamp",
];
const LOCKED = "database is locked";
const UTC_MICROS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const show = (value: unknown) => JSON.stringify(value === undefined ? null : value);

const servedOrders = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) =>
    line.startsWith("served /orders ") ? [line.slice("served /orders ".length)] : [],
  );

const toInstant = (value: string | number | null) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : value;

const exitAndMessage = (run: RunReport) =>
  run.message === undefined ? { exit: run.exit } : { exit: run.exit, message: run.message };

class Checker {
  readonly results: Array<CheckResult> = [];
  readonly step: string;
  readonly evidence: Evidence;

  constructor(step: string, evidence: Evidence) {
    this.step = step;
    this.evidence = evidence;
  }

  equal(name: string, actual: unknown, expected: unknown) {
    this.results.push({
      name: `${this.step}.${name}`,
      pass: show(actual) === show(expected),
      expected: show(expected),
      actual: show(actual),
    });
  }

  holds(name: string, pass: boolean, expected: string, actual: unknown) {
    this.results.push({ name: `${this.step}.${name}`, pass, expected, actual: show(actual) });
  }

  run(name: string) {
    return parseRun(this.evidence.log(name));
  }

  server(name: string) {
    return this.evidence.log(name);
  }

  table(name: string) {
    return this.evidence.snapshot.tables[name] ?? "missing";
  }

  get state() {
    return this.evidence.snapshot.state;
  }

  exit(label: string, run: RunReport, code: number) {
    this.holds(`${label}-exit`, run.exit === code, `exit ${code}`, exitAndMessage(run));
  }

  exitOrLocked(label: string, run: RunReport) {
    const lockedOut = run.exit === 1 && (run.message ?? "").includes(LOCKED);

    if (this.evidence.destination === "sqlite") {
      this.holds(
        `${label}-exit`,
        run.exit === 0 || lockedOut,
        `exit 0, or exit 1 with "${LOCKED}"`,
        exitAndMessage(run),
      );
    } else {
      this.equal(`${label}-exit`, exitAndMessage(run), { exit: 0 });
    }
  }

  rows(name: string, rows: number) {
    const stats = this.table(name);

    this.equal(`${name}-rows`, stats === "missing" ? "missing" : stats.rows, rows);
    this.equal(`${name}-distinct-ids`, stats === "missing" ? "missing" : stats.distinctIds, rows);
  }

  missing(name: string) {
    this.equal(`${name}-table`, this.table(name) === "missing" ? "missing" : "present", "missing");
  }

  loadIds(name: string, expected: ReadonlyArray<string | undefined>) {
    const stats = this.table(name);

    this.equal(
      `${name}-load-ids`,
      stats === "missing" ? "missing" : stats.loadIds,
      expected.toSorted((left = "", right = "") => left.localeCompare(right)),
    );
  }

  loadCount(name: string, count: number) {
    const stats = this.table(name);

    this.equal(`${name}-loads`, stats === "missing" ? "missing" : stats.loadIds.length, count);
  }

  stateResources(expected: ReadonlyArray<string>) {
    this.equal(
      "state-resources",
      this.state === "missing" ? "missing" : Object.keys(this.state.resources).toSorted(),
      expected,
    );
  }

  cursor(expected: Incremental) {
    const stats = this.table("orders");

    this.equal(
      "orders-state-cursor",
      this.state === "missing" ? "missing" : this.state.resources["orders"],
      expected,
    );
    this.equal(
      "orders-cursor-matches-max-row",
      stats === "missing" ? "missing" : toInstant(stats.maxCursor),
      expected.lastValue,
    );
  }

  sqliteTimestamps() {
    const stats = this.table("orders");
    const stored = stats === "missing" ? "missing" : stats.maxCursor;

    this.holds(
      "orders-timestamps-stored-as-utc-micros",
      typeof stored === "string" && UTC_MICROS.test(stored),
      "UTC text with six fraction digits",
      stored,
    );
  }

  healthyOrders(cursor: Incremental) {
    if (this.evidence.destination === "sqlite") {
      this.sqliteTimestamps();
    }

    this.rows("orders", 250);
    this.cursor(cursor);
    this.stateResources(["customers", "orders"]);
  }
}

type Step = (check: Checker) => void;

const crashKill: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 137);
  check.equal(
    "killed-while-orders-page-4-hangs",
    check
      .server("server")
      .findLast((line) => line.startsWith("hanging "))
      ?.split(" since=")[0],
    "hanging /orders page=4",
  );
  check.equal("batch-written-before-kill", run.progress.at(-1), "batch-loaded:orders:50");
  check.rows("customers", 5);
  check.missing("orders");
  check.stateResources(["customers"]);
};

const crashRerun: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
};

const firstLoad: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("orders-requests", served.length, 10);
  check.equal("orders-first-request", served[0], `page=1 since=${START} rows=25`);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
};

const incrementalTouch: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(FIRST_CURSOR.lastValue)} rows=5`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:3"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadIds("orders", [check.run("seed.run").loadId, run.loadId]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
};

const incrementalRepeat: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(TOUCHED_CURSOR.lastValue)} rows=1`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadCount("orders", 2);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
};

const failureFail: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 1);
  check.equal(
    "server-failed-page-3",
    check.server("server").some((line) => line.startsWith("failing /orders page=3 ")),
    true,
  );
  check.equal(
    "batch-written-before-failure",
    run.progress.includes("batch-loaded:orders:50"),
    true,
  );
  check.equal("retryable", run.retryable, true);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:failed"]);
  check.holds(
    "message-names-503",
    (run.message ?? "").includes("returned 503 Service Unavailable"),
    "a message containing: returned 503 Service Unavailable",
    run.message,
  );
  check.rows("customers", 5);
  check.missing("orders");
  check.stateResources(["customers"]);
};

const failureRecover: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
};

const schemaFirst: Step = (check) => {
  const run = check.run("run");
  const tables = check.state === "missing" ? {} : check.state.tables;

  firstLoad(check);
  check.equal("customers-created-columns", run.createdColumns["customers"], CUSTOMER_COLUMNS);
  check.equal("orders-created-columns", run.createdColumns["orders"], ORDER_COLUMNS);
  check.equal("customers-stored-columns", tables["customers"]?.columns, CUSTOMER_COLUMNS);
  check.equal("orders-stored-columns", tables["orders"]?.columns, ORDER_COLUMNS);
  check.equal("customers-write", tables["customers"]?.writeDisposition, "replace");
  check.equal("orders-write", tables["orders"]?.writeDisposition, "merge");
};

const schemaReplace: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [check.run("first.run").loadId]);
};

const schemaFullRefresh: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("orders-requests", served.length, 10);
  check.equal("orders-first-request", served[0], `page=1 since=${START} rows=25`);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.loadIds("customers", [run.loadId]);
};

const subsetRace: Step = (check) => {
  const full = check.run("run-a");
  const subset = check.run("run-b");

  check.exit("subset-run", subset, 0);
  check.equal("subset-outcomes", subset.outcomes, ["customers:loaded:5"]);
  check.exitOrLocked("full-run", full);
  check.rows("customers", 5);
  check.loadIds("customers", [subset.loadId]);

  if (full.exit === 0) {
    check.equal("full-outcomes", full.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
    check.healthyOrders(FIRST_CURSOR);
  } else {
    check.missing("orders");
    check.stateResources(["customers"]);
  }
};

const settle: Step = (check) => {
  const run = check.run("run");
  const ordersLoadedInRace = ["race.run-a", "race.run-b"].some(
    (name) => (check.run(name).rowCounts["orders"] ?? 0) > 0,
  );

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, [
    "customers:loaded:5",
    `orders:loaded:${ordersLoadedInRace ? 0 : 250}`,
  ]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadCount("orders", 1);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
};

const lockedRace: Step = (check) => {
  const waiting = check.run("run-a");
  const holder = check.run("run-b");

  check.exit("holder-run", holder, 0);
  check.equal("holder-outcomes", holder.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.exitOrLocked("waiting-run", waiting);

  if (waiting.exit === 0) {
    check.equal("waiting-run-saw-holder-cursor", waiting.outcomes, [
      "customers:loaded:5",
      "orders:loaded:0",
    ]);
  }

  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [holder.loadId]);
  check.rows("customers", 5);
  check.loadIds("customers", [waiting.exit === 0 ? waiting.loadId : holder.loadId]);
};

const concurrentRace: Step = (check) => {
  const runs = [check.run("run-a"), check.run("run-b")];

  runs.forEach((run, index) => {
    check.exitOrLocked(`run-${index === 0 ? "a" : "b"}`, run);
  });
  check.equal(
    "some-run-succeeded",
    runs.some((run) => run.exit === 0),
    true,
  );
  check.equal(
    "orders-loaded-once",
    runs.reduce((total, run) => total + (run.rowCounts["orders"] ?? 0), 0),
    250,
  );
  check.healthyOrders(FIRST_CURSOR);
  check.loadCount("orders", 1);
  check.rows("customers", 5);
  check.loadCount("customers", 1);
};

const STEPS = new Map<string, Step>([
  ["crash/kill", crashKill],
  ["crash/rerun", crashRerun],
  ["incremental/seed", firstLoad],
  ["incremental/touch", incrementalTouch],
  ["incremental/repeat", incrementalRepeat],
  ["failure/fail", failureFail],
  ["failure/recover", failureRecover],
  ["schema/first", schemaFirst],
  ["schema/replace", schemaReplace],
  ["schema/full-refresh", schemaFullRefresh],
  ["overlap-subset/race", subsetRace],
  ["overlap-subset/settle", settle],
  ["overlap-locked/race", lockedRace],
  ["overlap-locked/settle", settle],
  ["overlap-concurrent/race", concurrentRace],
  ["overlap-concurrent/settle", settle],
]);

export const checkStep = (step: string, evidence: Evidence) => {
  const definition = STEPS.get(step);
  const journey = step.split("/")[0] ?? step;
  const checker = new Checker(step, {
    ...evidence,
    log: (name) =>
      evidence.log(name.includes(".") ? `${journey}-${name}` : `${step.replace("/", "-")}.${name}`),
  });

  if (definition === undefined) {
    checker.holds("known-step", false, [...STEPS.keys()].join(", "), step);
  } else {
    definition(checker);
  }

  return checker.results;
};
