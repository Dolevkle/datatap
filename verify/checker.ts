import { parseRun } from "./report.ts";
import type { Incremental, Snapshot } from "./report.ts";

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

const LOCKED = "database is locked";
const CANCELLED = 'Pipeline "verify" was cancelled.';
const UTC_MICROS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const show = (value: unknown) => JSON.stringify(value === undefined ? null : value);

const toInstant = (value: string | number | null) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : value;

const exitAndMessage = (run: RunReport) =>
  run.message === undefined ? { exit: run.exit } : { exit: run.exit, message: run.message };

export class Checker {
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

  cancelled(label: string, run: RunReport) {
    this.equal(`${label}-exit`, exitAndMessage(run), { exit: 1, message: CANCELLED });
    this.equal(
      `${label}-stopped-before-release`,
      this.server("release").at(0),
      "stopped-before-release",
    );
    this.equal(`${label}-outcomes`, run.outcomes, ["customers:loaded:5", "orders:failed"]);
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
