import type { Checker } from "./checker.ts";
import type { CursorState } from "./report.ts";
import { servedOrders } from "./resume.checks.ts";

type Step = (check: Checker) => void;

const ORDERS = 250;

const WINDOW_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-11-29T00:00:00.000Z",
  boundary: ["[250]"],
};

const windowedRequests = (check: Checker) =>
  servedOrders(check.server("server")).filter((line) => line.includes(" window="));

const rowsFetched = (lines: ReadonlyArray<string>) =>
  lines.reduce((total, line) => total + Number(/ rows=(\d+)/.exec(line)?.[1] ?? 0), 0);

const killed: Step = (check) => {
  const run = check.run("run");
  const stats = check.table("orders");
  const stored = check.state === "missing" ? undefined : check.state["orders"]?.progress;
  const rows = stats === "missing" ? 0 : stats.rows;

  check.exit("run", run, 137);
  check.equal(
    "killed-while-a-page-hangs",
    check.server("server").some((line) => line.startsWith("hanging /orders page=3 ")),
    true,
  );
  check.holds("some-rows-committed", rows > 0 && rows < ORDERS, `1 to ${ORDERS - 1} rows`, rows);
  check.equal("orders-distinct-ids", stats === "missing" ? "missing" : stats.distinctIds, rows);
  check.holds(
    "progress-holds-windows",
    stored?.windows !== undefined && stored.windows.started >= 1,
    "a position that lists the started windows",
    stored?.windows,
  );
  check.equal(
    "progress-owned-by-the-only-load",
    stored?.loadId,
    stats === "missing" ? undefined : stats.loadIds[0],
  );
  check.equal("orders-loads", stats === "missing" ? "missing" : stats.loadIds.length, 1);
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    null,
  );
  check.stateTables(["customers", "orders"]);
};

const resumed: Step = (check) => {
  const run = check.run("run");
  const kept = check.evidence.previousRows("windows/kill", "orders") ?? 0;
  const [firstLoadId] = check.evidence.previousLoadIds("windows/kill", "orders");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("every-request-is-a-window-request", windowedRequests(check).length, served.length);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS - kept}`]);
  check.healthyOrders(WINDOW_CURSOR);
  check.loadIds("orders", [firstLoadId, run.loadId]);
  check.loadRows("orders", {
    [firstLoadId ?? "missing"]: kept,
    [run.loadId ?? "missing"]: ORDERS - kept,
  });
  check.holds(
    "committed-rows-not-fetched-again",
    rowsFetched(served) <= ORDERS - kept + 4 * 10,
    `at most ${ORDERS - kept} rows plus the pages in flight at the kill`,
    rowsFetched(served),
  );
};

const incremental: Step = (check) => {
  const run = check.run("run");
  const served = servedOrders(check.server("server"));

  check.exit("run", run, 0);
  check.equal("no-request-has-a-window", windowedRequests(check), []);
  check.equal(
    "one-sequential-stream-from-the-cursor",
    served.map((line) => line.split(" ").slice(0, 2).join(" ")),
    [`page=1 since=${String(WINDOW_CURSOR.value)}`],
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.healthyOrders(WINDOW_CURSOR);
  check.loadCount("orders", 2);
};

const backfill =
  (windowed: boolean): Step =>
  (check) => {
    const run = check.run("run");
    const served = servedOrders(check.server("server"));
    const windows = windowedRequests(check);

    check.exit("run", run, 0);
    check.equal("outcomes", run.outcomes, ["customers:loaded:5", `orders:loaded:${ORDERS}`]);
    check.equal("windowed-requests", windows.length, windowed ? served.length : 0);
    check.equal("records-fetched-once", rowsFetched(served), ORDERS);
    check.healthyOrders(WINDOW_CURSOR);
    check.loadIds("orders", [run.loadId]);
    check.note(windowed ? "windowed-wall-clock-ms" : "sequential-wall-clock-ms", run.wallClockMs);
    check.note("requests", served.length);

    if (!windowed) {
      const other = check.run("backfill-windowed.run").wallClockMs;

      check.note("windowed-wall-clock-ms", other);
      check.note(
        "speedup",
        other === undefined || run.wallClockMs === undefined
          ? undefined
          : Number((run.wallClockMs / other).toFixed(2)),
      );
    }
  };

export const windowSteps: ReadonlyArray<readonly [string, Step]> = [
  ["windows/kill", killed],
  ["windows/rerun", resumed],
  ["windows/incremental", incremental],
  ["windows/backfill-windowed", backfill(true)],
  ["windows/backfill-sequential", backfill(false)],
];
