import { createPipeline, defineResource, RunError } from "@datatap/core";
import type { Destination, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach } from "vite-plus/test";

import { sqlite } from "./sqlite.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-busy-"));
});

afterEach(() => {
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

const rowsOf = (resource: string) => defineResource({ name: resource, load: () => [{ id: 1 }] });

const countOf = (path: string, table: string) => {
  const database = new DatabaseSync(path);
  const row = database.prepare(`SELECT count(*) AS total FROM ${table}`).get();

  database.close();

  return row?.["total"];
};

const tablesOf = (path: string) => {
  const database = new DatabaseSync(path);
  const names = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row["name"]);

  database.close();

  return names;
};

const cancelledOnceCommitting = (inner: Destination, cancel: AbortController): Destination => ({
  ...inner,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          commit: (signal) => {
            const committing = transaction.commit(signal);

            cancel.abort();

            return committing;
          },
        };
      },
    };
  },
});

describe("busyTimeoutMs", () => {
  it.prop(
    "rejects a negative integer and a fraction",
    [
      Schema.Union([
        Schema.Int.check(Schema.isBetween({ minimum: -1_000_000, maximum: -1 })),
        Schema.Finite.check(Schema.makeFilter((value) => !Number.isInteger(value))),
      ]),
    ],
    ([busyTimeoutMs]) => {
      expect(() => sqlite({ path: ":memory:", busyTimeoutMs })).toThrow(
        new TypeError(`busyTimeoutMs must be a non-negative integer, got ${busyTimeoutMs}.`),
      );
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects %s",
    (busyTimeoutMs) => {
      expect(() => sqlite({ path: ":memory:", busyTimeoutMs })).toThrow(TypeError);
    },
  );

  it.prop(
    "accepts zero and any positive integer",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))],
    ([busyTimeoutMs]) => {
      expect(sqlite({ path: ":memory:", busyTimeoutMs }).name).toBe("sqlite");
    },
  );
});

describe("two runs on one file", () => {
  it("fails at once as transient when the timeout is zero and another run holds the write lock", async () => {
    const path = join(directory, "busy.db");
    const holder = new DatabaseSync(path);

    holder.exec(
      "CREATE TABLE _datatap_state (pipeline_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    holder.exec("BEGIN IMMEDIATE");

    const error = await runErrorOf(
      createPipeline({ name: "busy", destination: sqlite({ path, busyTimeoutMs: 0 }) }).run(
        rowsOf("rows"),
      ),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
    expect(error.hint).toContain("busyTimeoutMs");
    expect(error.cause).toMatchObject({ cause: { errcode: 5 } });
    holder.close();
  });

  it("does not block another run while its source is still waiting for data", async () => {
    const path = join(directory, "lazy.db");
    const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
    const { promise: waiting, resolve: markWaiting } = Promise.withResolvers<void>();
    const slow = defineResource({
      name: "slow",
      async *load() {
        markWaiting();
        await gate;
        yield { id: 1 };
      },
    });
    const first = createPipeline({
      name: "lazy",
      destination: sqlite({ path, busyTimeoutMs: 0 }),
    }).run(slow);

    await waiting;
    await createPipeline({
      name: "lazy",
      destination: sqlite({ path, busyTimeoutMs: 0 }),
    }).run(rowsOf("quick"));
    openGate();
    await first;

    expect(countOf(path, "quick")).toBe(1);
    expect(countOf(path, "slow")).toBe(1);
  });

  it("connects and reads no state while another connection holds the write lock on a fresh file", async () => {
    const path = join(directory, "fresh.db");
    const holder = new DatabaseSync(path);

    holder.exec("BEGIN IMMEDIATE");
    holder.exec("CREATE TABLE other (id INTEGER)");

    const connection = await sqlite({ path, busyTimeoutMs: 60_000 }).connect();

    expect(await connection.readState("anything", new AbortController().signal)).toBeUndefined();
    await connection.close();
    holder.exec("COMMIT");
    expect(tablesOf(path)).toStrictEqual(["other"]);
    holder.close();
  });

  it("stops at once when cancelled while another connection holds the write lock on a fresh file", async () => {
    const path = join(directory, "fresh.db");
    const holder = new DatabaseSync(path);
    const cancel = new AbortController();

    holder.exec("BEGIN IMMEDIATE");
    holder.exec("CREATE TABLE other (id INTEGER)");

    const error = await runErrorOf(
      createPipeline({ name: "fresh", destination: sqlite({ path, busyTimeoutMs: 60_000 }) }).run(
        rowsOf("rows"),
        {
          signal: cancel.signal,
          onProgress: (event) => {
            if (event.kind === "resource-started") {
              cancel.abort();
            }
          },
        },
      ),
    );

    expect(error.kind).toBe("cancelled");
    holder.exec("COMMIT");
    expect(tablesOf(path)).toStrictEqual(["other"]);
    holder.close();
  });

  it("reads state once a writer that locks out readers lets go", async () => {
    const path = join(directory, "exclusive.db");
    const holder = new DatabaseSync(path);
    const connection = await sqlite({ path, busyTimeoutMs: 60_000 }).connect();

    holder.exec("BEGIN EXCLUSIVE");

    const reading = connection.readState("anything", new AbortController().signal);

    holder.exec("COMMIT");

    await expect(reading).resolves.toBeUndefined();
    await connection.close();
    holder.close();
  });

  it("stops waiting to read state when the signal aborts", async () => {
    const path = join(directory, "exclusive.db");
    const holder = new DatabaseSync(path);
    const cancel = new AbortController();
    const connection = await sqlite({ path, busyTimeoutMs: 60_000 }).connect();

    holder.exec("BEGIN EXCLUSIVE");

    const reading = connection.readState("anything", cancel.signal);

    cancel.abort();

    await expect(reading).rejects.toMatchObject({
      message: "Cancelled while waiting to read state.",
    });
    await connection.close();
    holder.exec("ROLLBACK");
    holder.close();
  });

  it("creates the state table in the first transaction", async () => {
    const path = join(directory, "fresh.db");
    const connection = await sqlite({ path }).connect();

    expect(tablesOf(path)).toStrictEqual([]);

    const transaction = await connection.begin();

    expect(await transaction.readState("anything")).toBeUndefined();
    await transaction.commit(new AbortController().signal);
    await connection.close();
    expect(tablesOf(path)).toStrictEqual(["_datatap_state"]);
  });
});

describe("cancelling a commit that waits for a reader", () => {
  const table: TableSchema = {
    name: "rows",
    writeDisposition: "append",
    columns: [{ name: "id", type: "bigint", primaryKey: false }],
  };

  it("stops waiting, rolls back and leaves nothing that a later commit could pick up", async () => {
    const path = join(directory, "shared.db");
    const shared = new DatabaseSync(path);
    const reader = new DatabaseSync(path);
    const cancel = new AbortController();
    const connection = await sqlite({ database: shared, busyTimeoutMs: 60_000 }).connect();
    const transaction = await connection.begin();

    await transaction.lockResource({ pipeline: "p", resource: "rows" }, cancel.signal);
    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.insert(table, [{ id: 1 }]);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sqlite_master").get();

    const committing = transaction.commit(cancel.signal);

    cancel.abort(new Error("run cancelled"));

    await expect(committing).rejects.toMatchObject({
      message: "Cancelled while waiting to commit.",
    });
    await transaction.rollback();
    reader.exec("COMMIT");

    expect(shared.isTransaction).toBe(false);
    expect(
      reader.prepare("SELECT name FROM sqlite_master WHERE name = 'rows'").all(),
    ).toStrictEqual([]);
    await connection.close();
    reader.close();
    shared.close();
  });

  it("fails the run as cancelled, reports the resource failed and commits nothing", async () => {
    const path = join(directory, "reader.db");
    const reader = new DatabaseSync(path);
    const cancel = new AbortController();

    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sqlite_master").get();

    const error = await runErrorOf(
      createPipeline({
        name: "reader",
        destination: cancelledOnceCommitting(sqlite({ path, busyTimeoutMs: 60_000 }), cancel),
      }).run(rowsOf("rows"), { signal: cancel.signal }),
    );

    reader.exec("COMMIT");

    expect(error.kind).toBe("cancelled");
    expect(error.resources.map(({ status }) => status)).toStrictEqual(["failed"]);
    expect(tablesOf(path)).toStrictEqual([]);
    reader.close();
  });
});
