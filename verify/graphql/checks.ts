import type { Checker } from "../checker.ts";
import { FIRST_CURSOR, START, TOUCHED_CURSOR } from "../cursors.ts";
import { NOTES_CURSOR } from "../dependent.checks.ts";

type Step = (check: Checker) => void;

const PAGE_ROWS = 25;
const PAGES = 10;
const ORDERS = PAGES * PAGE_ROWS;
const PREFIX = "POST /graphql ";
const SENT = /^(served|throttled|partial|hanging|rejected) POST \/graphql /;

const graphqlLines = (lines: ReadonlyArray<string>) => lines.filter((line) => SENT.test(line));

const withKind = (kind: string, lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.startsWith(`${kind} ${PREFIX}`));

const page = (number: number, since: string, rows: number) =>
  `page=${number} after=${number === 1 ? "-" : String((number - 1) * PAGE_ROWS)} updatedSince=${since} first=${PAGE_ROWS} rows=${rows}`;

const served = (number: number, since: string, rows = PAGE_ROWS) =>
  `served ${PREFIX}${page(number, since, rows)}`;

const throttled = (number: number, since: string) =>
  `throttled ${PREFIX}${page(number, since, 0).replace(/ first=.*$/, "")}`;

const pagesFrom = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => served(first + index, START));

const storedAfter = (check: Checker) =>
  check.state === "missing" ? undefined : check.state["orders"]?.progress?.after;

const committedUpTo = (check: Checker, pages: number, loadId: string | undefined) => {
  const stored = check.state === "missing" ? undefined : check.state["orders"]?.progress;
  const owner = loadId ?? stored?.loadId ?? "missing";

  check.rows("customers", 5);
  check.rows("orders", pages * PAGE_ROWS);
  check.equal("orders-progress-loadId", stored?.loadId, owner);
  check.equal("orders-progress-after", storedAfter(check), String(pages * PAGE_ROWS));
  check.loadIds("orders", [owner]);
  check.equal(
    "orders-state-cursor",
    check.state === "missing" ? "missing" : check.state["orders"]?.cursor,
    null,
  );
  check.stateTables(["customers", "orders"]);
};

const noRejections = (check: Checker, lines: ReadonlyArray<string>) => {
  check.equal("no-rejected-requests", withKind("rejected", lines), []);
};

const graphqlSeed: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
  check.equal(
    "graphql-requests-carry-cursor-and-page-in-the-variables",
    graphqlLines(lines),
    pagesFrom(1, PAGES),
  );
  noRejections(check, lines);
};

const graphqlTouch: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal("graphql-requests", graphqlLines(lines), [served(1, String(FIRST_CURSOR.value), 5)]);
  noRejections(check, lines);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:3"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadIds("orders", [check.run("seed.run").loadId, run.loadId]);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
};

const graphqlRepeat: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal("graphql-requests", graphqlLines(check.server("server")), [
    served(1, String(TOUCHED_CURSOR.value), 1),
  ]);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:0"]);
  check.healthyOrders(TOUCHED_CURSOR);
  check.loadCount("orders", 2);
  check.equal("refunded-ids", check.evidence.snapshot.refunded, [1, 2, 3]);
};

const resumeKill: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 137);
  check.equal(
    "killed-while-a-page-hangs",
    withKind("hanging", check.server("server")).at(-1)?.split(" after=")[0],
    `hanging ${PREFIX}page=6`,
  );
  check.equal("checkpointed-before-kill", run.progress.at(-1), "resource-checkpointed:orders");
  committedUpTo(check, 4, undefined);
};

const resumeRerun: Step = (check) => {
  const run = check.run("run");
  const [firstLoadId] = check.evidence.previousLoadIds("graphql-resume/kill", "orders");

  check.exit("run", run, 0);
  check.equal("graphql-requests", graphqlLines(check.server("server")), pagesFrom(5, PAGES));
  check.equal("outcomes", run.outcomes, [
    "customers:loaded:5",
    `orders:loaded:${ORDERS - 4 * PAGE_ROWS}`,
  ]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [firstLoadId, run.loadId]);
  check.loadRows("orders", {
    [firstLoadId ?? "missing"]: 4 * PAGE_ROWS,
    [run.loadId ?? "missing"]: ORDERS - 4 * PAGE_ROWS,
  });
  check.rows("customers", 5);
  check.loadIds("customers", [run.loadId]);
};

const throttledRetry: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");
  const sent = [
    ...pagesFrom(1, 4),
    throttled(5, START),
    throttled(5, START),
    ...pagesFrom(5, PAGES),
  ];

  check.exit("run", run, 0);
  check.equal("graphql-requests-retry-the-same-page", graphqlLines(lines), sent);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "orders:loaded:250"]);
  check.healthyOrders(FIRST_CURSOR);
  check.loadIds("orders", [run.loadId]);
  check.rows("customers", 5);
};

const throttledPartial: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.failed("run", run, {
    kind: "data",
    retryable: false,
    hintIncludes: "Check the query",
    outcomes: ["customers:loaded:5", "orders:failed"],
  });
  check.holds(
    "message-names-the-error",
    (run.message ?? "").includes("FIELD_UNAVAILABLE: Cannot read items of some orders"),
    "a message containing: FIELD_UNAVAILABLE: Cannot read items of some orders",
    run.message,
  );
  check.equal("graphql-requests-stop-at-the-partial-page", graphqlLines(lines), [
    ...pagesFrom(1, 2),
    `partial ${PREFIX}${page(3, START, 0).replace(/ first=.*$/, "")}`,
  ]);
  committedUpTo(check, 2, run.loadId);
};

const operationLines = (operation: string, lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.startsWith(`served ${PREFIX}${operation} `));

const customersPage = (number: number) =>
  `served ${PREFIX}Customers page=${number} after=${number === 1 ? "-" : String((number - 1) * 2)}`;

const notesPage = (customer: number, page: number, rows: number) =>
  `served ${PREFIX}CustomerNotes customer=${customer} page=${page} after=${page === 1 ? "-" : "2"} updatedSince=${START} rows=${rows}`;

const dependentRun: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "notes:loaded:15"]);
  check.equal(
    "customers-fetched-for-the-resource-and-again-for-the-child",
    operationLines("Customers", lines),
    [1, 2, 3, 1, 2, 3].map(customersPage),
  );
  check.equal(
    "notes-requests-in-parent-order-with-the-parent-id-as-a-variable",
    operationLines("CustomerNotes", lines),
    [1, 2, 3, 4, 5].flatMap((customer) => [notesPage(customer, 1, 2), notesPage(customer, 2, 1)]),
  );
  noRejections(check, lines);
  check.rows("customers", 5);
  check.rows("notes", 15);
  check.loadIds("notes", [run.loadId]);
  check.cursor(NOTES_CURSOR, "notes");
  check.equal("notes-carry-parent-id", check.evidence.snapshot.misparented, 0);
  check.equal(
    "child-stores-no-resume-position",
    check.state === "missing" ? "missing" : check.state["notes"]?.progress,
    undefined,
  );
  check.stateTables(["customers", "notes"]);
};

const nestedGuard: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.failed("run", run, {
    kind: "data",
    retryable: false,
    hintIncludes: "",
    outcomes: ["customers:failed"],
  });
  check.holds(
    "message-names-the-nested-connection",
    (run.message ?? "").includes("data.customers.nodes[0].notes has more pages"),
    "a message containing: data.customers.nodes[0].notes has more pages",
    run.message,
  );
  check.holds(
    "message-gives-both-ways-out",
    /parent and parentVariables.*leave pageInfo out/.test(run.message ?? ""),
    "a message naming parent and parentVariables, and leaving pageInfo out",
    run.message,
  );
  check.equal("only-the-first-page-was-requested", graphqlLines(lines), [
    `served ${PREFIX}CustomersWithNotes rows=2`,
  ]);
  noRejections(check, lines);
  check.missing("customers");
  check.equal("no-state-stored", check.state === "missing" ? [] : Object.keys(check.state), []);
};

export const graphqlSteps: ReadonlyArray<readonly [string, Step]> = [
  ["graphql/seed", graphqlSeed],
  ["graphql/touch", graphqlTouch],
  ["graphql/repeat", graphqlRepeat],
  ["graphql-resume/kill", resumeKill],
  ["graphql-resume/rerun", resumeRerun],
  ["graphql-throttled/retry", throttledRetry],
  ["graphql-throttled/partial", throttledPartial],
  ["graphql-dependent/run", dependentRun],
  ["graphql-nested/run", nestedGuard],
];
