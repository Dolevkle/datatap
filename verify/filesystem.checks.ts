import type { Checker } from "./checker.ts";
import type { Incremental } from "./report.ts";

type Step = (check: Checker) => void;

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
const ORDERS = 250;
const TOUCHED = 3;
const LOST_RACE_HINT = "The files this run wrote were removed";

const servedOrders = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) =>
    line.startsWith("served /orders ") ? [line.slice("served /orders ".length)] : [],
  );

const appendedOrders = (check: Checker, rows: number, cursor: Incremental) => {
  const stats = check.table("orders");

  check.equal(
    "orders-rows-and-distinct-ids",
    stats === "missing" ? "missing" : [stats.rows, stats.distinctIds],
    [rows, ORDERS],
  );
  check.cursor(cursor);
  check.stateResources(["customers", "orders"]);
};

const incrementalTouch: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(FIRST_CURSOR.lastValue)} rows=5`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${TOUCHED}`]);
  appendedOrders(check, ORDERS + TOUCHED, TOUCHED_CURSOR);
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
  appendedOrders(check, ORDERS + TOUCHED, TOUCHED_CURSOR);
  check.loadCount("orders", 2);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
};

const concurrentRace: Step = (check) => {
  const runs = [check.run("run-a"), check.run("run-b")];
  const lostConflict = (run: (typeof runs)[number]) =>
    run.exit === 1 &&
    run.kind === "transient" &&
    run.retryable === true &&
    (run.hint ?? "").includes(LOST_RACE_HINT);

  runs.forEach((run, index) => {
    check.holds(
      `run-${index === 0 ? "a" : "b"}-committed-or-lost-a-conflict`,
      run.exit === 0 || lostConflict(run),
      "exit 0, or exit 1 as transient after removing its files (state conflict or held lock)",
      { exit: run.exit, kind: run.kind, retryable: run.retryable, hint: run.hint },
    );
  });
  check.holds(
    "one-run-committed",
    runs.some((run) => run.exit === 0),
    "at least one run exits 0",
    runs.map((run) => run.exit),
  );
  check.equal(
    "orders-loaded-once",
    runs.reduce((total, run) => total + (run.rowCounts["orders"] ?? 0), 0),
    ORDERS,
  );
  check.healthyOrders(FIRST_CURSOR);
  check.loadCount("orders", 1);
  check.rows("customers", 5);
  check.loadCount("customers", 1);
};

const nothingStored = (check: Checker) => {
  check.missing("customers");
  check.missing("orders");
  check.equal("state", check.state, "missing");
};

const heldLock: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "transient",
    retryable: true,
    hintIncludes: "delete the .lock file",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  nothingStored(check);
};

const missingBucket: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "data",
    retryable: false,
    hintIncludes: "bucket does not exist",
    outcomes: ["customers:skipped", "orders:skipped"],
  });
  nothingStored(check);
};

const unreachableEndpoint: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "transient",
    retryable: true,
    hintIncludes: "S3 could not be reached",
    outcomes: ["customers:skipped", "orders:skipped"],
  });
  nothingStored(check);
};

export const filesystemSteps: ReadonlyArray<readonly [string, Step]> = [
  ["incremental/touch", incrementalTouch],
  ["incremental/repeat", incrementalRepeat],
  ["overlap-concurrent/race", concurrentRace],
  ["destination-failure/locked", heldLock],
  ["destination-failure/no-bucket", missingBucket],
  ["destination-failure/unreachable", unreachableEndpoint],
];
