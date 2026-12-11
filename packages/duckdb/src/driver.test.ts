import { SqlDriver } from "@datatap/sql";
import type { SqlStatement } from "@datatap/sql";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { duckdbDriver } from "./driver.ts";
import { connectionCount, memoryDatabase, select } from "./duckdb.test-utils.ts";

const sql = (text: string): SqlStatement => ({ sql: text, values: [] });

const driverOn = (instance: Parameters<typeof duckdbDriver>[0]) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(duckdbDriver(instance));

    return yield* SqlDriver.pipe(Effect.provideContext(context));
  });

const tables = "SELECT table_name FROM information_schema.tables WHERE table_name = 't'";

describe("the DuckDB driver", () => {
  it.effect("shows what a transaction wrote to other connections only once it commits", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const driver = yield* driverOn({ instance });
      const transaction = yield* driver.open("t");

      yield* driver.execute(sql("CREATE TABLE t (id BIGINT)"));
      yield* driver.execute(sql("INSERT INTO t VALUES (1)"));

      expect(yield* Effect.promise(() => select(connection, tables))).toStrictEqual([]);

      yield* transaction.commit;

      expect(yield* Effect.promise(() => select(connection, "SELECT id FROM t"))).toStrictEqual([
        { id: "1" },
      ]);
    }),
  );

  it.effect("undoes what a transaction wrote when it rolls back, and can begin again", () =>
    Effect.gen(function* () {
      const { instance } = yield* memoryDatabase;
      const driver = yield* driverOn({ instance });
      const transaction = yield* driver.open("t");

      yield* driver.execute(sql("CREATE TABLE t (id BIGINT)"));
      yield* transaction.rollback;

      expect(yield* driver.query(sql(tables))).toStrictEqual([]);

      const next = yield* driver.open("t");

      yield* next.rollback;
    }),
  );

  it.effect("lets another connection open a table once its transaction commits or rolls back", () =>
    Effect.gen(function* () {
      const { instance } = yield* memoryDatabase;
      const first = yield* driverOn({ instance });
      const second = yield* driverOn({ instance });
      const finished: Array<string> = [];

      yield* Effect.flatMap(first.open("t"), (transaction) => transaction.commit);
      finished.push("first commit");
      yield* Effect.flatMap(second.open("t"), (transaction) => transaction.rollback);
      finished.push("second rollback");
      yield* Effect.flatMap(first.open("t"), (transaction) => transaction.commit);
      finished.push("first commit again");

      expect(finished).toStrictEqual(["first commit", "second rollback", "first commit again"]);
    }),
  );

  it.effect("lets another connection open a table after a BEGIN on it failed", () =>
    Effect.gen(function* () {
      const { instance } = yield* memoryDatabase;
      const first = yield* driverOn({ instance });
      const second = yield* driverOn({ instance });
      const open = yield* first.open("a");
      const failure = yield* Effect.flip(first.open("b"));

      expect(failure.cause).toMatchObject({
        message: expect.stringMatching(/cannot start a transaction within a transaction/),
      });
      yield* Effect.flatMap(second.open("b"), (transaction) => transaction.commit);
      yield* open.commit;
    }),
  );

  it.effect(
    "ends a transaction whose COMMIT failed without a rollback error, and frees its table",
    () =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;
        const first = yield* driverOn({ instance });
        const second = yield* driverOn({ instance });

        yield* first.execute(sql("CREATE TABLE t (id BIGINT PRIMARY KEY)"));

        const transaction = yield* first.open("t");

        yield* first.execute(sql("INSERT INTO t VALUES (1)"));
        yield* Effect.promise(() => connection.run("INSERT INTO t VALUES (1)"));

        const failure = yield* Effect.flip(transaction.commit);

        expect(failure.cause).toMatchObject({
          message: expect.stringMatching(/^TransactionContext Error: Failed to commit:/),
        });
        expect(yield* Effect.exit(transaction.rollback)).toStrictEqual(Exit.void);
        yield* Effect.flatMap(second.open("t"), (next) => next.commit);
        yield* Effect.flatMap(first.open("t"), (next) => next.rollback);
      }),
  );

  it.effect("sets its state table up once, however many connections open at the same time", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;

      yield* Effect.all(
        Array.from({ length: 5 }, () => driverOn({ instance })),
        { concurrency: "unbounded" },
      );

      expect(
        yield* Effect.promise(() =>
          select(connection, "SELECT table_name FROM information_schema.tables"),
        ),
      ).toStrictEqual([{ table_name: "_datatap_state" }]);
    }),
  );

  it.effect("closes its connection when its scope closes", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const baseline = yield* Effect.promise(() => connectionCount(connection));

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* driverOn({ instance });

          expect(yield* Effect.promise(() => connectionCount(connection))).toBe(baseline + 1);
        }),
      );

      expect(yield* Effect.promise(() => connectionCount(connection))).toBe(baseline);
    }),
  );

  it.effect("writes no rows without touching the table or leaving a stage behind", () =>
    Effect.gen(function* () {
      const { instance } = yield* memoryDatabase;
      const driver = yield* driverOn({ instance });
      const table = {
        name: "t",
        writeDisposition: "append",
        columns: [{ name: "id", type: "bigint", primaryKey: false }],
      } as const;

      yield* driver.write(table, [], "insert");
      yield* driver.write(table, [], "upsert");

      expect(yield* driver.query(sql(tables))).toStrictEqual([]);
    }),
  );
});
