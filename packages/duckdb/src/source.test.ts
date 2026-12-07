import { datatap, memory, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { SqlReadError, sqlSource } from "@datatap/sql";
import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { join } from "node:path";

import { duckdb } from "./duckdb.ts";
import {
  connectionCount,
  fileDatabase,
  memoryDatabase,
  otherProcessHolding,
  select,
  temporaryDirectory,
} from "./duckdb.test-utils.ts";
import { classifyDuckdbError } from "./failures.ts";
import { duckdbReader } from "./reader.ts";
import { duckdbSource } from "./source.ts";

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

describe("failures while reading", () => {
  it.effect(
    "rejects a table that does not exist as an unclassified failure that keeps the driver error",
    () =>
      Effect.gen(function* () {
        const { instance } = yield* memoryDatabase;
        const error = yield* Effect.promise(() =>
          runErrorOf(
            datatap({ destination: memory() }).run(duckdbSource({ instance }).table("nope")),
          ),
        );

        expect([error.kind, error.retryable]).toStrictEqual(["unknown", false]);
        expect(error.cause).toMatchObject({
          _tag: "ExtractError",
          cause: {
            _tag: "SqlReadError",
            source: "duckdb",
            table: "nope",
            cause: { message: expect.stringContaining("nope") },
          },
        });
        expect(error.cause).toMatchObject({ cause: { cause: expect.any(Error) } });
        expect(error.cause).toMatchObject({ cause: expect.any(SqlReadError) });
      }),
  );

  it.effect("rejects a file another process holds as transient", () =>
    Effect.gen(function* () {
      const path = join(yield* temporaryDirectory, "held.duckdb");
      const error = yield* Effect.scoped(
        Effect.andThen(
          otherProcessHolding(path),
          Effect.promise(() =>
            runErrorOf(
              datatap({ destination: memory() }).run(duckdbSource({ path }).table("held")),
            ),
          ),
        ),
      );

      expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
      expect(error.hint).toContain("Another process");
    }),
  );
});

const abortingAfterFirstPage = (inner: Resource, controller: AbortController): Resource => ({
  ...inner,
  async *load(context) {
    for await (const page of inner.load(context)) {
      yield page;
      controller.abort();
    }
  },
});

const observed = (instance: DuckDBInstance) => {
  const released = Promise.withResolvers<void>();
  const reader = duckdbReader({ instance }).pipe(
    Layer.provideMerge(
      Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(() => released.resolve()))),
    ),
  );

  return {
    released: released.promise,
    source: sqlSource({ name: "duckdb", reader, classify: classifyDuckdbError }),
  };
};

describe("the reader connection", () => {
  it.effect("is released when a load ends", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;

      const { released, source } = observed(instance);

      yield* Effect.promise(async () => {
        await connection.run("CREATE TABLE items (id BIGINT PRIMARY KEY)");
        await connection.run("INSERT INTO items VALUES (1), (2), (3)");
        await datatap({ destination: memory() }).run(source.table("items", { primaryKey: "id" }));
        await released;
      });

      expect(yield* Effect.promise(() => connectionCount(connection))).toBe(1);
    }),
  );

  it.effect("is released when a load fails", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;

      const { released, source } = observed(instance);

      yield* Effect.promise(async () => {
        await runErrorOf(datatap({ destination: memory() }).run(source.table("nope")));
        await released;
      });

      expect(yield* Effect.promise(() => connectionCount(connection))).toBe(1);
    }),
  );

  it("is released when the run's signal aborts mid-load", async () => {
    const instance = await DuckDBInstance.create(":memory:", { threads: "1" });
    const connection = await instance.connect();
    const controller = new AbortController();
    const { released, source } = observed(instance);

    await connection.run("CREATE TABLE items (id BIGINT PRIMARY KEY)");
    await connection.run("INSERT INTO items VALUES (1), (2), (3), (4), (5), (6)");

    const error = await runErrorOf(
      datatap({ destination: memory(), batchSize: 1 }).run(
        abortingAfterFirstPage(
          source.table("items", { primaryKey: "id", pageSize: 2 }),
          controller,
        ),
        { signal: controller.signal },
      ),
    );

    await released;

    expect(error.kind).toBe("cancelled");
    expect(await connectionCount(connection)).toBe(1);
    connection.closeSync();
    instance.closeSync();
  });
});

describe("duckdbSource", () => {
  it.effect("never writes to the database it reads", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;

      yield* Effect.promise(async () => {
        await connection.run("CREATE TABLE items (id BIGINT PRIMARY KEY)");
        await connection.run("INSERT INTO items VALUES (1), (2)");
        await datatap({ destination: memory() }).run(
          duckdbSource({ instance }).table("items", { primaryKey: "id" }),
        );
      });

      const tables = yield* Effect.promise(() =>
        select(connection, "SELECT table_name FROM information_schema.tables ORDER BY table_name"),
      );

      expect(tables).toStrictEqual([{ table_name: "items" }]);
    }),
  );

  it.effect("works beside a destination on the same file in one process", () =>
    Effect.gen(function* () {
      const { path, connection } = yield* fileDatabase;

      yield* Effect.promise(async () => {
        await connection.run("CREATE TABLE src (id BIGINT PRIMARY KEY, label VARCHAR)");
        await connection.run("INSERT INTO src VALUES (1, 'a'), (2, 'b'), (3, 'c')");
        await datatap({ destination: duckdb({ path }) }).run(
          duckdbSource({ path }).table("src", { primaryKey: "id", table: "dst", pageSize: 2 }),
        );
      });

      const rows = yield* Effect.promise(() =>
        select(connection, "SELECT id, label FROM dst ORDER BY id"),
      );

      expect(rows).toStrictEqual([
        { id: "1", label: "a" },
        { id: "2", label: "b" },
        { id: "3", label: "c" },
      ]);
    }),
  );
});
