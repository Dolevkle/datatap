import type { Checker } from "./checker.ts";
import { FIRST_CURSOR } from "./cursors.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;
const LOST_RACE_HINT = "The files this run wrote were removed";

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
    outcomes: ["customers:failed", "orders:skipped"],
  });
  nothingStored(check);
};

const unreachableEndpoint: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "transient",
    retryable: true,
    hintIncludes: "S3 could not be reached",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  nothingStored(check);
};

export const filesystemSteps: ReadonlyArray<readonly [string, Step]> = [
  ["overlap-concurrent/race", concurrentRace],
  ["destination-failure/locked", heldLock],
  ["destination-failure/no-bucket", missingBucket],
  ["destination-failure/unreachable", unreachableEndpoint],
];
