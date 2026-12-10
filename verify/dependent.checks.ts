import type { Checker } from "./checker.ts";
import { START } from "./cursors.ts";
import type { CursorState } from "./report.ts";

type Step = (check: Checker) => void;

export const NOTES_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-01-01T00:02:00.000Z",
  boundary: ["[103]", "[203]", "[303]", "[403]", "[503]"],
};
const GROWN_NOTES_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-06-01T00:05:00.000Z",
  boundary: ["[504]"],
};
const CUSTOMERS = [1, 2, 3, 4, 5];

const servedNotes = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) =>
    /^served \/customers\/\d/.test(line) ? [line.slice("served ".length)] : [],
  );

const servedCustomers = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.startsWith("served /customers rows="));

const noteRequest = (customer: number, page: number, since: string, rows: number) =>
  `/customers/${customer}/notes page=${page} since=${since} rows=${rows}`;

const dependentFail: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");
  const requests = servedNotes(lines);

  check.exit("run", run, 1);
  check.equal("customers-requests", servedCustomers(lines).length, 2);
  check.equal("notes-requests-in-parent-order", requests, [
    noteRequest(1, 1, START, 2),
    noteRequest(1, 2, START, 1),
    noteRequest(2, 1, START, 2),
    noteRequest(2, 2, START, 1),
  ]);
  check.equal(
    "server-failed-customer-3",
    lines.some((line) => line.startsWith("failing /customers/3/notes page=1 ")),
    true,
  );
  check.equal("batch-written-before-failure", run.progress.includes("batch-loaded:notes:2"), true);
  check.equal("retryable", run.retryable, true);
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "notes:failed"]);
  check.holds(
    "message-names-customer-3",
    /GET http:\/\/127\.0\.0\.1:\d+\/customers\/3\/notes\S* returned 503 /.test(run.message ?? ""),
    "a message naming GET .../customers/3/notes returned 503",
    run.message,
  );
  check.rows("customers", 5);
  check.missing("notes");
  check.stateTables(["customers"]);
};

const dependentRecover: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal("customers-requests", servedCustomers(lines).length, 2);
  check.equal(
    "notes-requests-in-parent-order",
    servedNotes(lines),
    CUSTOMERS.flatMap((customer) => [
      noteRequest(customer, 1, START, 2),
      noteRequest(customer, 2, START, 1),
    ]),
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "notes:loaded:15"]);
  check.rows("customers", 5);
  check.rows("notes", 15);
  check.loadIds("notes", [run.loadId]);
  check.cursor(NOTES_CURSOR, "notes");
  check.equal("notes-carry-parent-id", check.evidence.snapshot.misparented, 0);
  check.stateTables(["customers", "notes"]);
};

const dependentGrow: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal(
    "notes-requests-send-the-child-cursor",
    servedNotes(check.server("server")),
    CUSTOMERS.map((customer) => noteRequest(customer, 1, String(NOTES_CURSOR.value), 2)),
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "notes:loaded:5"]);
  check.rows("notes", 20);
  check.loadIds("notes", [check.run("recover.run").loadId, run.loadId]);
  check.cursor(GROWN_NOTES_CURSOR, "notes");
  check.equal("notes-carry-parent-id", check.evidence.snapshot.misparented, 0);
};

const dependentRepeat: Step = (check) => {
  const run = check.run("run");

  check.exit("run", run, 0);
  check.equal(
    "notes-requests-send-the-child-cursor",
    servedNotes(check.server("server")),
    CUSTOMERS.map((customer) =>
      noteRequest(customer, 1, String(GROWN_NOTES_CURSOR.value), customer === 5 ? 1 : 0),
    ),
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "notes:loaded:0"]);
  check.rows("notes", 20);
  check.loadCount("notes", 2);
  check.cursor(GROWN_NOTES_CURSOR, "notes");
  check.equal("notes-carry-parent-id", check.evidence.snapshot.misparented, 0);
};

const dependentDrop: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal(
    "notes-requests-skip-dropped-customer",
    servedNotes(lines),
    CUSTOMERS.flatMap((customer) =>
      customer === 2
        ? []
        : [noteRequest(customer, 1, START, 2), noteRequest(customer, 2, START, 1)],
    ),
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:4", "notes:loaded:12"]);
  check.rows("customers", 4);
  check.rows("notes", 12);
  check.equal("notes-carry-parent-id", check.evidence.snapshot.misparented, 0);
};

const dependentConcurrent: Step = (check) => {
  const run = check.run("run");
  const lines = check.server("server");

  check.exit("run", run, 0);
  check.equal(
    "notes-gate-opened-by-three-requests",
    lines.filter((line) => line.startsWith("notes-gate-opened ")),
    ["notes-gate-opened count 3"],
  );
  check.equal(
    "notes-requests-each-served-once",
    servedNotes(lines).toSorted(),
    CUSTOMERS.flatMap((customer) => [
      noteRequest(customer, 1, START, 2),
      noteRequest(customer, 2, START, 1),
    ]).toSorted(),
  );
  check.equal("outcomes", run.outcomes, ["customers:loaded:5", "notes:loaded:15"]);
  check.rows("notes", 15);
  check.loadIds("notes", [run.loadId]);
  check.cursor(NOTES_CURSOR, "notes");
  check.equal("notes-carry-parent-id", check.evidence.snapshot.misparented, 0);
};

export const dependentSteps: ReadonlyArray<readonly [string, Step]> = [
  ["dependent/fail", dependentFail],
  ["dependent/recover", dependentRecover],
  ["dependent/grow", dependentGrow],
  ["dependent/repeat", dependentRepeat],
  ["dependent-drop/run", dependentDrop],
  ["dependent-concurrent/run", dependentConcurrent],
];
