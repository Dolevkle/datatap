import { datatap, resource, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";

import { duckdb } from "./duckdb.ts";
import { classifyDuckdbError } from "./failures.ts";
import {
  beforeCommit,
  memoryDatabase,
  otherProcessHolding,
  readOnlyDatabase,
  select,
  temporaryDirectory,
} from "./duckdb.test-utils.ts";

const rows = resource("rows", { load: () => [{ id: 1 }] });

const readings = (id: number) => resource("readings", { load: () => [{ id }] });

const accounts = (id: number, owner: string) =>
  resource("accounts", { write: "merge", primaryKey: "id", load: () => [{ id, owner }] });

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

const rejection = async (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const failureKind = (statement: string, setup?: string) =>
  Effect.gen(function* () {
    const { connection } = yield* memoryDatabase;

    if (setup !== undefined) {
      yield* Effect.promise(() => connection.run(setup));
    }

    const error = yield* Effect.promise(() => rejection(connection.run(statement)));

    return classifyDuckdbError(error)?.kind;
  });

describe("classifying the errors DuckDB raises", () => {
  it.effect("treats a NOT NULL violation as data", () =>
    Effect.gen(function* () {
      const kind = yield* failureKind(
        "INSERT INTO a VALUES (NULL)",
        "CREATE TABLE a (v VARCHAR NOT NULL)",
      );

      expect(kind).toBe("data");
    }),
  );

  it.effect("treats a duplicate primary key as data", () =>
    Effect.gen(function* () {
      const kind = yield* failureKind(
        "INSERT INTO a VALUES (1), (1)",
        "CREATE TABLE a (id BIGINT PRIMARY KEY)",
      );

      expect(kind).toBe("data");
    }),
  );

  it.effect("treats a failed conversion as data", () =>
    Effect.gen(function* () {
      expect(yield* failureKind("SELECT CAST('abc' AS INTEGER)")).toBe("data");
    }),
  );

  it.effect("treats a value out of range as data", () =>
    Effect.gen(function* () {
      expect(yield* failureKind("SELECT CAST(300 AS TINYINT)")).toBe("data");
    }),
  );

  it.effect("treats two transactions updating one row as transient", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const other = yield* Effect.promise(() => instance.connect());

      yield* Effect.promise(() => connection.run("CREATE TABLE t (id BIGINT, v VARCHAR)"));
      yield* Effect.promise(() => connection.run("INSERT INTO t VALUES (1, 'x')"));
      yield* Effect.promise(() => connection.run("BEGIN TRANSACTION"));
      yield* Effect.promise(() => other.run("BEGIN TRANSACTION"));
      yield* Effect.promise(() => connection.run("UPDATE t SET v = 'a' WHERE id = 1"));

      const error = yield* Effect.promise(() =>
        rejection(other.run("UPDATE t SET v = 'b' WHERE id = 1")),
      );

      expect(classifyDuckdbError(error)?.kind).toBe("transient");
      other.closeSync();
    }),
  );

  it.effect("treats two transactions creating one table as transient", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const other = yield* Effect.promise(() => instance.connect());

      yield* Effect.promise(() => connection.run("BEGIN TRANSACTION"));
      yield* Effect.promise(() => other.run("BEGIN TRANSACTION"));
      yield* Effect.promise(() => connection.run("CREATE TABLE c (id BIGINT)"));

      const error = yield* Effect.promise(() => rejection(other.run("CREATE TABLE c (id BIGINT)")));

      expect(classifyDuckdbError(error)?.kind).toBe("transient");
      other.closeSync();
    }),
  );

  it.effect("leaves an error it does not know unclassified", () =>
    Effect.gen(function* () {
      const { connection } = yield* memoryDatabase;
      const error = yield* Effect.promise(() => rejection(connection.run("SELECT * FROM missing")));

      expect(classifyDuckdbError(error)).toBeUndefined();
    }),
  );
});

describe("duckdb failure kinds", () => {
  it.effect(
    "rejects a value the column cannot hold as data and keeps the driver error as the cause",
    () =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;
        const tap = datatap({ destination: duckdb({ instance }) });

        yield* Effect.promise(() => tap.run(readings(1)));
        yield* Effect.promise(() => connection.run("ALTER TABLE readings ALTER id TYPE TINYINT"));

        const error = yield* Effect.promise(() => runErrorOf(tap.run(readings(500))));

        expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
        expect(error.cause).toMatchObject({
          _tag: "DestinationError",
          operation: "insert rows",
          cause: { message: expect.stringMatching(/^Conversion Error:/) },
        });
      }),
  );

  it.effect(
    "fails a commit that a writer outside datatap beat as transient, and the rerun writes over it",
    () =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;
        const tap = datatap({ destination: duckdb({ instance }) });

        yield* Effect.promise(() => tap.run(accounts(1, "datatap")));

        const outsider = beforeCommit(duckdb({ instance }), async () => {
          await connection.run("INSERT INTO accounts (id, owner) VALUES (2, 'app')");
        });
        const error = yield* Effect.promise(() =>
          runErrorOf(datatap({ destination: outsider }).run(accounts(2, "datatap"))),
        );

        expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
        expect(error.hint).toContain("outside datatap's lock");
        expect(error.cause).toMatchObject({
          _tag: "DestinationError",
          operation: "commit",
          cause: { message: expect.stringMatching(/^TransactionContext Error: Failed to commit:/) },
        });

        yield* Effect.promise(() => tap.run(accounts(2, "datatap")));

        expect(
          yield* Effect.promise(() =>
            select(connection, "SELECT id, owner FROM accounts ORDER BY id"),
          ),
        ).toStrictEqual([
          { id: "1", owner: "datatap" },
          { id: "2", owner: "datatap" },
        ]);
      }),
  );

  it.effect("rejects a database opened read-only as auth with a hint about permissions", () =>
    Effect.gen(function* () {
      const instance = yield* readOnlyDatabase;
      const error = yield* Effect.promise(() =>
        runErrorOf(datatap({ destination: duckdb({ instance }) }).run(rows)),
      );

      expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
      expect(error.hint).toContain("permissions");
      expect(error.cause).toMatchObject({
        _tag: "DestinationError",
        operation: "connect",
        cause: { message: expect.stringMatching(/read-only mode/) },
      });
    }),
  );

  it.effect("rejects a file another process holds as transient, and runs once it lets go", () =>
    Effect.gen(function* () {
      const path = join(yield* temporaryDirectory, "held.duckdb");
      const holder = yield* Effect.scoped(
        Effect.andThen(
          otherProcessHolding(path),
          Effect.promise(() => runErrorOf(datatap({ destination: duckdb({ path }) }).run(rows))),
        ),
      );

      expect([holder.kind, holder.retryable]).toStrictEqual(["transient", true]);
      expect(holder.hint).toContain("Another process");
      expect(holder.cause).toMatchObject({
        _tag: "DestinationError",
        operation: "connect",
        cause: { message: expect.stringMatching(/^IO Error: Could not set lock on file/) },
      });
      yield* Effect.promise(() =>
        expect(datatap({ destination: duckdb({ path }) }).run(rows)).resolves.toBeDefined(),
      );
    }),
  );
});
