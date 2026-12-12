import type { TableSchema } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { sqlConnection } from "./connection.ts";
import { TEST_DIALECT, failure, show, withDriver } from "./sql.test-utils.ts";
import type { DriverScript } from "./sql.test-utils.ts";
import { readState, writeState } from "./state.ts";
import { deleteRows } from "./delete.ts";
import { addColumn, createTable, truncate, writeRows } from "./tables.ts";

const id = { name: "id", type: "bigint", primaryKey: true } as const;

const note = { name: "note", type: "text", primaryKey: false } as const;

const rows: TableSchema = { name: "rows", writeDisposition: "merge", columns: [id, note] };

const EXISTS = "query STATE TABLE EXISTS";

const READ_STATE = `query ${show(readState(TEST_DIALECT, "rows"))}`;

const present = (statement: { readonly sql: string }, stored: ReadonlyArray<unknown>) =>
  statement.sql === "STATE TABLE EXISTS" ? [{ present: 1 }] : stored;

const connect = (script?: DriverScript) => {
  const driver = withDriver(script);
  const connection = sqlConnection.pipe(Effect.provide(driver.layer));

  return {
    log: driver.log,
    connection,
    transaction: Effect.flatMap(connection, (open) => open.begin),
  };
};

describe("reading a table's state outside a transaction", () => {
  it.effect("finds nothing, without asking for the row, while there is no state table", () =>
    Effect.gen(function* () {
      const { connection, log } = connect();

      expect(yield* Effect.flatMap(connection, (open) => open.readState("rows"))).toBeUndefined();
      expect(log).toStrictEqual([EXISTS]);
    }),
  );

  it.effect("finds nothing when the state table has no row for the table", () =>
    Effect.gen(function* () {
      const { connection, log } = connect({ rows: (statement) => present(statement, []) });

      expect(yield* Effect.flatMap(connection, (open) => open.readState("rows"))).toBeUndefined();
      expect(log).toStrictEqual([EXISTS, READ_STATE]);
    }),
  );

  it.effect.prop("returns the stored state text of the table", [Schema.String], ([state]) =>
    Effect.gen(function* () {
      const { connection } = connect({ rows: (statement) => present(statement, [{ state }]) });

      expect(yield* Effect.flatMap(connection, (open) => open.readState("rows"))).toBe(state);
    }),
  );

  it.effect("fails as a driver error when a row has no text state", () =>
    Effect.gen(function* () {
      const { connection } = connect({ rows: (statement) => present(statement, [{ state: 5 }]) });
      const error = yield* Effect.flip(
        Effect.flatMap(connection, (open) => open.readState("rows")),
      );

      expect(error).toBeInstanceOf(DriverError);
      expect(error.cause).toBeInstanceOf(Error);
    }),
  );
});

describe("claiming a table", () => {
  it.effect("runs no SQL and opens nothing before the claim", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect();

      yield* transaction;

      expect(log).toStrictEqual([]);
    }),
  );

  it.effect("opens for the table, then reads that table's state", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect({ rows: () => [{ state: '{"version":2}' }] });
      const open = yield* transaction;

      expect(yield* open.claim("rows")).toBe('{"version":2}');
      expect(log).toStrictEqual(["open rows", READ_STATE]);
    }),
  );

  it.effect("opens once however many times it claims", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect();
      const open = yield* transaction;

      expect(yield* open.claim("rows")).toBeUndefined();
      yield* open.claim("rows");

      expect(log).toStrictEqual(["open rows", READ_STATE, READ_STATE]);
    }),
  );

  it.effect("stays idle when opening fails, so the next claim opens again", () =>
    Effect.gen(function* () {
      const failing = failure("lock timeout");
      const { transaction, log } = connect({ beforeOpen: Effect.fail(failing) });
      const open = yield* transaction;

      expect(yield* Effect.flip(open.claim("rows"))).toBe(failing);
      expect(yield* Effect.flip(open.claim("rows"))).toBe(failing);
      yield* open.commit;
      yield* open.rollback;

      expect(log).toStrictEqual(["open rows", "open rows"]);
    }),
  );

  it.effect("stays idle when interrupted while opening, with nothing to roll back", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect({ beforeOpen: Effect.never });
      const open = yield* transaction;
      const claiming = yield* Effect.forkChild(open.claim("rows"));

      yield* Effect.yieldNow;
      yield* Fiber.interrupt(claiming);
      yield* open.rollback;
      yield* open.commit;

      expect(log).toStrictEqual(["open rows"]);
    }),
  );

  it.effect("counts as open once the state read has failed, so it can be rolled back", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect({ rows: () => [{ state: 5 }] });
      const open = yield* transaction;

      expect(yield* Effect.flip(open.claim("rows"))).toBeInstanceOf(DriverError);
      yield* open.rollback;

      expect(log).toStrictEqual(["open rows", READ_STATE, "rollback"]);
    }),
  );
});

describe("writing through a claimed transaction", () => {
  it.effect("executes the engine's changes as the statements the builders give, in order", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect();
      const open = yield* transaction;

      yield* open.claim("rows");
      yield* open.applySchemaChanges([
        { kind: "create-table", table: rows },
        { kind: "add-columns", table: rows, columns: [note, id] },
      ]);
      yield* open.truncate(rows);
      yield* open.insert(rows, [{ id: 1, note: "a" }]);
      yield* open.upsert(rows, [{ id: 2 }, { id: 3, note: "c" }]);
      yield* open.delete?.(rows, [{ id: 2 }, { id: 4 }]) ?? Effect.void;
      yield* open.upsert(rows, [{ id: 2, note: "again" }]);
      yield* TestClock.setTime(Date.UTC(2026, 0, 2, 3, 4, 5, 678));
      yield* open.writeState("rows", "{}");

      expect(log.slice(2)).toStrictEqual(
        [
          createTable(TEST_DIALECT, rows),
          addColumn(TEST_DIALECT, rows, note),
          addColumn(TEST_DIALECT, rows, id),
          truncate(TEST_DIALECT, rows),
          ...writeRows(TEST_DIALECT, rows, [{ id: 1, note: "a" }], "insert"),
          ...writeRows(TEST_DIALECT, rows, [{ id: 2 }, { id: 3, note: "c" }], "upsert"),
          ...deleteRows(TEST_DIALECT, rows, [{ id: 2 }, { id: 4 }]),
          ...writeRows(TEST_DIALECT, rows, [{ id: 2, note: "again" }], "upsert"),
          writeState(TEST_DIALECT, "rows", "{}", "2026-01-02T03:04:05.678Z"),
        ].map((statement) => `execute ${show(statement)}`),
      );
    }),
  );
});

const claimed = Effect.fnUntraced(function* (script?: DriverScript) {
  const { transaction, log } = connect(script);
  const open = yield* transaction;

  yield* open.claim("rows");

  return { open, log };
});

describe("ending a transaction", () => {
  it.effect("commits once and then does nothing more, not even a rollback", () =>
    Effect.gen(function* () {
      const { open, log } = yield* claimed();

      yield* open.commit;
      yield* open.commit;
      yield* open.rollback;

      expect(log.slice(2)).toStrictEqual(["commit"]);
    }),
  );

  it.effect("rolls back once and then does nothing more, not even a commit", () =>
    Effect.gen(function* () {
      const { open, log } = yield* claimed();

      yield* open.rollback;
      yield* open.rollback;
      yield* open.commit;

      expect(log.slice(2)).toStrictEqual(["rollback"]);
    }),
  );

  it.effect("does nothing when it never claimed", () =>
    Effect.gen(function* () {
      const { transaction, log } = connect();
      const open = yield* transaction;

      yield* open.commit;
      yield* open.rollback;

      expect(log).toStrictEqual([]);
    }),
  );

  it.effect("stays open when the commit fails, so it can be rolled back", () =>
    Effect.gen(function* () {
      const failing = failure("could not commit");
      const { open, log } = yield* claimed({ onCommit: Effect.fail(failing) });

      expect(yield* Effect.flip(open.commit)).toBe(failing);
      yield* open.rollback;

      expect(log.slice(2)).toStrictEqual(["commit", "rollback"]);
    }),
  );

  it.effect("stays open when the rollback fails, so it can be tried again", () =>
    Effect.gen(function* () {
      const failing = failure("could not roll back");
      const { open, log } = yield* claimed({ onRollback: Effect.fail(failing) });

      expect(yield* Effect.flip(open.rollback)).toBe(failing);
      expect(yield* Effect.flip(open.rollback)).toBe(failing);

      expect(log.slice(2)).toStrictEqual(["rollback", "rollback"]);
    }),
  );
});
