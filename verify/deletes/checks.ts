import type { Checker } from "../checker.ts";
import { FIRST_CURSOR } from "../cursors.ts";
import type { CursorState } from "../report.ts";
import { servedOrders } from "../resume.checks.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;

const RETIRED = 5;

const REVIVED = 2;

const RETIRED_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-07-01T00:05:00.000Z",
  boundary: ["[5]"],
};

const REVIVED_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-08-01T00:02:00.000Z",
  boundary: ["[2]"],
};

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);

const SEEDED_IDS = range(1, ORDERS);

const RETIRED_IDS = range(RETIRED + 1, ORDERS);

const REVIVED_IDS = [...range(1, REVIVED), ...RETIRED_IDS];

const storedCursor = (check: Checker) =>
  check.state === "missing" ? "missing" : check.state["orders"]?.cursor;

const isInstant = (value: string | number | undefined) =>
  typeof value === "string" ? new Date(Date.parse(value)).toISOString() : value;

const instantCursor = (check: Checker, expected: CursorState) => {
  const stored = storedCursor(check);

  check.equal(
    "orders-state-cursor",
    stored === null || stored === "missing"
      ? stored
      : { ...stored, value: isInstant(stored.value) },
    expected,
  );
};

const orderIds = (check: Checker, expected: ReadonlyArray<number>) => {
  check.equal("orders-ids", check.evidence.snapshot.orderIds, expected);
  check.rows("orders", expected.length);
};

const deletedColumn = (check: Checker, present: boolean) => {
  const columns = check.state === "missing" ? [] : check.state["orders"]?.columns;

  check.equal("orders-deleted-column", columns.includes("deleted:bool"), present);
};

const deletesSeed: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS}`]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: 0 });
  check.healthyOrders(FIRST_CURSOR);
  orderIds(check, SEEDED_IDS);
  check.loadIds("orders", [run.loadId]);
  deletedColumn(check, false);
};

const deletesRetire: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("seed.run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(FIRST_CURSOR.value)} rows=${2 + RETIRED}`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: RETIRED });
  orderIds(check, RETIRED_IDS);
  check.loadRows("orders", { [seed.loadId ?? ""]: ORDERS - RETIRED });
  check.progress("orders", "none");
  instantCursor(check, RETIRED_CURSOR);
  check.stateTables(["customers", "orders"]);
  deletedColumn(check, true);
};

const deletesRevive: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("seed.run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(RETIRED_CURSOR.value)} rows=${1 + REVIVED}`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${REVIVED}`]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: 0 });
  orderIds(check, REVIVED_IDS);
  check.loadRows("orders", {
    [seed.loadId ?? ""]: ORDERS - RETIRED,
    [run.loadId ?? ""]: REVIVED,
  });
  check.progress("orders", "none");
  instantCursor(check, REVIVED_CURSOR);
  check.stateTables(["customers", "orders"]);
};

const deletesRepeat: Step = (check) => {
  const run = check.run("run");
  const seed = check.run("seed.run");
  const revive = check.run("revive.run");

  check.exit("run", run, 0);
  check.equal("orders-requests", servedOrders(check.server("server")), [
    `page=1 since=${String(REVIVED_CURSOR.value)} rows=1`,
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.equal("deleted-counts", run.deletedCounts, { customers: 0, orders: 0 });
  orderIds(check, REVIVED_IDS);
  check.loadRows("orders", {
    [seed.loadId ?? ""]: ORDERS - RETIRED,
    [revive.loadId ?? ""]: REVIVED,
  });
  instantCursor(check, REVIVED_CURSOR);
};

export const deleteSteps: ReadonlyArray<readonly [string, Step]> = [
  ["deletes/seed", deletesSeed],
  ["deletes/retire", deletesRetire],
  ["deletes/revive", deletesRevive],
  ["deletes/repeat", deletesRepeat],
];
