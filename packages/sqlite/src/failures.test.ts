import { createPipeline, defineResource, RunError } from "@datatap/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { classifySqliteError } from "./failures.ts";
import { sqlite } from "./sqlite.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-failures-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const thrownBy = (run: () => void): Error => {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }

    throw error;
  }

  throw new Error("Expected the statement to fail.");
};

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const rows = defineResource({ name: "rows", load: () => [{ id: 1 }] });

const readings = (id: number) => defineResource({ name: "readings", load: () => [{ id }] });

describe("node:sqlite errors", () => {
  it("classifies a busy database as transient with a hint about busyTimeoutMs", () => {
    const path = join(directory, "busy.db");
    const holder = new DatabaseSync(path);
    const waiting = new DatabaseSync(path);

    holder.exec("BEGIN IMMEDIATE");

    const error = thrownBy(() => waiting.exec("BEGIN IMMEDIATE"));

    expect(error).toMatchObject({ errcode: 5 });
    expect(classifySqliteError(error)).toMatchObject({
      kind: "transient",
      hint: expect.stringContaining("busyTimeoutMs"),
    });
    holder.close();
    waiting.close();
  });

  it("classifies a locked table as transient", () => {
    const database = new DatabaseSync(":memory:");

    database.exec("CREATE TABLE t (id INTEGER)");
    database.exec("INSERT INTO t VALUES (1)");

    const reading = database.prepare("SELECT id FROM t").iterate();
    reading.next();

    const error = thrownBy(() => database.exec("DROP TABLE t"));

    expect(error).toMatchObject({ errcode: 6 });
    expect(classifySqliteError(error)?.kind).toBe("transient");
    database.close();
  });

  it.each([
    ["a unique constraint", "INSERT INTO t VALUES (1, 'a')", 1555],
    ["a not null constraint", "INSERT INTO t VALUES (2, NULL)", 1299],
    ["a check constraint", "INSERT INTO t VALUES (60, 'e')", 275],
    ["a datatype mismatch", "INSERT INTO t VALUES ('not an integer', 'f')", 20],
    ["a value that is too big", "INSERT INTO t VALUES (7, zeroblob(2000000000))", 18],
  ])("classifies %s as data", (_what, sql, errcode) => {
    const database = new DatabaseSync(":memory:");

    database.exec(
      "CREATE TABLE t (id INTEGER PRIMARY KEY CHECK (id < 50), name TEXT NOT NULL); INSERT INTO t VALUES (1, 'x')",
    );

    const error = thrownBy(() => database.exec(sql));

    expect(error).toMatchObject({ errcode });
    expect(classifySqliteError(error)?.kind).toBe("data");
    database.close();
  });

  it("classifies a bind index out of range as data", () => {
    const database = new DatabaseSync(":memory:");
    const error = thrownBy(() => database.prepare("SELECT 1").all(1));

    expect(error).toMatchObject({ errcode: 25 });
    expect(classifySqliteError(error)?.kind).toBe("data");
    database.close();
  });

  it("classifies a read-only database as auth", () => {
    const path = join(directory, "readonly.db");
    const writer = new DatabaseSync(path);

    writer.exec("CREATE TABLE t (id INTEGER)");
    writer.close();

    const readonly = new DatabaseSync(path, { readOnly: true });
    const error = thrownBy(() => readonly.exec("INSERT INTO t VALUES (1)"));

    expect(error).toMatchObject({ errcode: 8 });
    expect(classifySqliteError(error)).toMatchObject({ kind: "auth" });
    readonly.close();
  });

  it.each([
    ["a syntax error", "SELEC 1"],
    ["a missing table", "SELECT * FROM nope"],
  ])("leaves %s unclassified", (_what, sql) => {
    const database = new DatabaseSync(":memory:");

    expect(classifySqliteError(thrownBy(() => database.exec(sql)))).toBeUndefined();
    database.close();
  });

  it("leaves an unreachable path unclassified", () => {
    const error = thrownBy(() => new DatabaseSync(join(directory, "missing", "data.db")));

    expect(error).toMatchObject({ errcode: 14 });
    expect(classifySqliteError(error)).toBeUndefined();
  });
});

describe("sqlite failure kinds in a run", () => {
  it("rejects a read-only database as auth, not retryable, with a hint about permissions", async () => {
    const path = join(directory, "readonly.db");

    new DatabaseSync(path).close();

    const readonly = new DatabaseSync(path, { readOnly: true });
    const error = await runErrorOf(
      createPipeline({ name: "readonly", destination: sqlite({ database: readonly }) }).run(rows),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
    expect(error.hint).toContain("permissions");
    expect(error.cause).toMatchObject({ _tag: "DestinationError", cause: { errcode: 8 } });
    readonly.close();
  });

  it("rejects a value a constraint refuses as data and keeps the driver error as the cause", async () => {
    const database = new DatabaseSync(join(directory, "data.db"));
    const pipeline = createPipeline({ name: "constrained", destination: sqlite({ database }) });

    await pipeline.run(readings(1));
    database.exec(
      "CREATE TRIGGER small BEFORE INSERT ON readings WHEN NEW.id >= 100 BEGIN SELECT RAISE(ABORT, 'too large'); END",
    );

    const error = await runErrorOf(pipeline.run(readings(500)));

    expect(error.cause).toMatchObject({ _tag: "DestinationError", operation: "insert rows" });
    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
    database.close();
  });
});
