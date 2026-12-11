import { datatap, memory, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { SqlReadError, sqlSource } from "@datatap/sql";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { classifySqliteError } from "./failures.ts";
import { sqliteReader } from "./reader.ts";
import { sqliteSource } from "./source.ts";

let directory: string;

let database: DatabaseSync;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-source-"));
  database = new DatabaseSync(":memory:");
});

afterEach(() => {
  database.close();
  rmSync(directory, { recursive: true, force: true });
});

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

const failureOf = async (resource: Resource, resumeFrom?: string) => {
  try {
    const pages: Array<object> = [];

    for await (const page of resource.load({
      lastValue: undefined,
      resumeFrom,
      signal: new AbortController().signal,
      setEstimatedTotal: () => {},
    })) {
      pages.push(page);
    }
  } catch (error) {
    return error;
  }

  return undefined;
};

const loadError = async (resource: Resource, resumeFrom?: string) => {
  const error = await failureOf(resource, resumeFrom);

  if (!(error instanceof SqlReadError)) {
    throw new Error(`Expected a SqlReadError, got ${String(error)}`);
  }

  return error;
};

describe("failures while reading", () => {
  it("rejects a table that does not exist as an unclassified failure that keeps the driver error", async () => {
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(sqliteSource({ database }).table("nope")),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["unknown", false]);
    expect(error.cause).toMatchObject({
      _tag: "ExtractError",
      cause: { _tag: "SqlReadError", source: "sqlite", table: "nope" },
    });
  });

  it("rejects a database another connection holds locked as transient, with a hint that names busyTimeoutMs", async () => {
    const path = join(directory, "busy.db");
    const holder = new DatabaseSync(path);

    holder.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
    holder.exec("BEGIN EXCLUSIVE");

    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        sqliteSource({ path, busyTimeoutMs: 0 }).table("items"),
      ),
    );

    holder.close();

    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
    expect(error.hint).toContain("busyTimeoutMs");
    expect(error.hint).not.toContain("destination");
  });

  it("rejects an unknown cursor column with the database's own message", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");

    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        sqliteSource({ database }).table("items", { cursor: { field: "missing" } }),
      ),
    );

    expect(error.message).toContain("missing");
  });

  it("rejects NULL cursor values from a first load without a start as data", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, updated TEXT)");
    database.exec("INSERT INTO items VALUES (1, NULL), (2, '2026-01-01T00:00:00.000000Z')");

    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        sqliteSource({ database }).table("items", {
          primaryKey: "id",
          cursor: { field: "updated" },
        }),
      ),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
  });

  it("skips NULL cursor values when the cursor has a start", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, updated TEXT)");
    database.exec("INSERT INTO items VALUES (1, NULL), (2, '2026-01-02T00:00:00.000000Z')");

    const destination = memory();

    await datatap({ destination }).run(
      sqliteSource({ database }).table("items", {
        primaryKey: "id",
        cursor: { field: "updated", start: "2026-01-01T00:00:00.000000Z" },
      }),
    );

    expect(destination.rows("items").map((row) => row["id"])).toStrictEqual([2]);
  });

  it("fails as data, naming the column, when a full page ends on a NULL key column", async () => {
    database.exec("CREATE TABLE items (id INTEGER, tenant TEXT)");
    database.exec("INSERT INTO items VALUES (1, 'a'), (2, NULL)");

    const error = await loadError(
      sqliteSource({ database }).table("items", { primaryKey: ["id", "tenant"], pageSize: 2 }),
    );

    expect(error).toMatchObject({ kind: "data", table: "items" });
    expect(error.message).toContain('"tenant"');
  });
});

describe("a stored position that cannot be used", () => {
  it.each([
    ["not JSON", "garbage"],
    ["another version", '{"version":2,"after":[1,"a"]}'],
    ["a different order key width", '{"version":1,"after":[1]}'],
  ])("fails as data with a hint to restart: %s", async (_what, stored) => {
    database.exec("CREATE TABLE items (id INTEGER, tenant TEXT)");

    const error = await loadError(
      sqliteSource({ database }).table("items", { primaryKey: ["id", "tenant"], pageSize: 2 }),
      stored,
    );

    expect(error.kind).toBe("data");
    expect(error.hint).toContain("restart: true");
  });
});

const counted = (database: DatabaseSync) => {
  const state = { released: 0 };
  const reader = Layer.merge(
    sqliteReader({ database }, 0),
    Layer.effectDiscard(
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          state.released += 1;
        }),
      ),
    ),
  );

  return {
    state,
    source: sqlSource({ name: "sqlite", reader, classify: classifySqliteError }),
  };
};

describe("the reader connection", () => {
  it("is released when a load ends", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
    database.exec("INSERT INTO items VALUES (1), (2), (3)");

    const { state, source } = counted(database);

    await datatap({ destination: memory() }).run(source.table("items", { primaryKey: "id" }));

    expect(state.released).toBe(1);
  });

  it("is released when a load fails", async () => {
    const { state, source } = counted(database);

    await runErrorOf(datatap({ destination: memory() }).run(source.table("nope")));

    expect(state.released).toBe(1);
  });

  it("is released when the run's signal aborts mid-load", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
    database.exec("INSERT INTO items VALUES (1), (2), (3), (4), (5), (6)");

    const { state, source } = counted(database);
    const controller = new AbortController();
    const inner = source.table("items", { primaryKey: "id", pageSize: 2 });
    const aborting: Resource = {
      ...inner,
      async *load(context) {
        for await (const page of inner.load(context)) {
          yield page;
          controller.abort();
        }
      },
    };
    const error = await runErrorOf(
      datatap({ destination: memory(), batchSize: 1 }).run(aborting, {
        signal: controller.signal,
      }),
    );

    expect(error.kind).toBe("cancelled");
    expect(state.released).toBe(1);
  });
});

describe("sqliteSource", () => {
  it("never writes to the database it reads", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
    database.exec("INSERT INTO items VALUES (1), (2)");

    await datatap({ destination: memory() }).run(
      sqliteSource({ database }).table("items", { primaryKey: "id" }),
    );

    expect(
      database
        .prepare("SELECT name FROM sqlite_master ORDER BY name")
        .all()
        .map((row) => row["name"]),
    ).toStrictEqual(["items"]);
  });

  it("rejects a busyTimeoutMs that is not a non-negative integer at construction", () => {
    expect(() => sqliteSource({ database, busyTimeoutMs: -1 })).toThrow(TypeError);
    expect(() => sqliteSource({ database, busyTimeoutMs: 1.5 })).toThrow(TypeError);
  });

  it("deletes the rows of table rows the deleted function marks", async () => {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, removed INTEGER)");
    database.exec("INSERT INTO items VALUES (1, 0), (2, 0), (3, 0)");

    const destination = memory();
    const tap = datatap({ destination });
    const items = sqliteSource({ database }).table("items", {
      write: "merge",
      primaryKey: "id",
      deleted: (row) => "removed" in row && row.removed === 1,
    });

    await tap.run(items);
    database.exec("UPDATE items SET removed = 1 WHERE id = 2");

    const second = await tap.run(items);

    expect(destination.rows("items").map((row) => row["id"])).toStrictEqual([1, 3]);
    expect([second.resources[0]?.rowCount, second.resources[0]?.deletedCount]).toStrictEqual([
      2, 1,
    ]);
  });
});
