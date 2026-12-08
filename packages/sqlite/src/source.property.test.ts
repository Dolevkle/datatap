import { datatap, memory } from "@datatap/core";
import { SqlReader } from "@datatap/sql";
import type { SqlStatement } from "@datatap/sql";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { DatabaseSync } from "node:sqlite";

import { sqliteReader } from "./reader.ts";
import { sqliteSource } from "./source.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Int64 = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value >= -(2n ** 63n) && value < 2n ** 63n),
);

const Bytes = Schema.Array(intBetween(0, 255)).check(Schema.isMaxLength(6));

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

const queryOn = (database: DatabaseSync, statement: SqlStatement) =>
  Effect.flatMap(SqlReader, (reader) => reader.query(statement)).pipe(
    Effect.provide(sqliteReader({ database }, 0)),
  );

const thrown = (build: () => void) => {
  try {
    build();

    return "accepted";
  } catch (error) {
    return error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`;
  }
};

describe("sqliteSource().table", () => {
  it.prop(
    "accepts only a positive safe integer for pageSize, with a TypeError that names it",
    [Schema.Union([Schema.Finite, Schema.Int, Schema.Literals([0, -1, 2 ** 53, 2 ** 53 - 1])])],
    ([pageSize]) => {
      const database = new DatabaseSync(":memory:");
      const message = thrown(() => {
        sqliteSource({ database }).table("items", { pageSize });
      });

      database.close();

      const valid = Number.isSafeInteger(pageSize) && pageSize > 0;

      expect(message === "accepted").toBe(valid);
      expect(valid || (message.includes("pageSize") && message.includes(String(pageSize)))).toBe(
        true,
      );
    },
  );
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  "rejects pageSize %s",
  (pageSize) => {
    const database = new DatabaseSync(":memory:");

    expect(() => sqliteSource({ database }).table("items", { pageSize })).toThrow(TypeError);
    database.close();
  },
);

describe("the sqlite reader", () => {
  it.effect.prop(
    "returns integers as numbers when safe and bigints beyond, blobs as hex, and keeps reals, text and NULL",
    [Int64, intBetween(-1000, 1000), Schema.Literals(["", "é", "日本", "🙂", "a'b", "x y"]), Bytes],
    ([integer, real, text, bytes]) =>
      Effect.gen(function* () {
        const database = new DatabaseSync(":memory:");

        database.exec("CREATE TABLE t (i INTEGER, r REAL, s TEXT, b BLOB, n TEXT)");
        database
          .prepare("INSERT INTO t VALUES (?, ?, ?, ?, NULL)")
          .run(integer, real + 0.25, text, Uint8Array.from(bytes));

        const [row] = yield* queryOn(database, { sql: "SELECT * FROM t", values: [] });

        database.close();

        expect(row).toStrictEqual({
          i: integer >= -(2n ** 53n) + 1n && integer <= 2n ** 53n - 1n ? Number(integer) : integer,
          r: real + 0.25,
          s: text,
          b: bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(""),
          n: null,
        });
      }),
  );

  it.effect.prop(
    "binds a bigint parameter exactly, so a key near 2^63 compares equal to the stored value",
    [Int64],
    ([key]) =>
      Effect.gen(function* () {
        const database = new DatabaseSync(":memory:");

        database.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
        const insert = database.prepare("INSERT INTO t VALUES (?)");

        insert.setReadBigInts(true);
        insert.run(key);

        const rows = yield* queryOn(database, {
          sql: "SELECT id FROM t WHERE id = ?",
          values: [key],
        });

        database.close();

        expect(rows).toHaveLength(1);
      }),
  );
});

const POSITION = Symbol.for("@datatap/core/position");

const loaded = async (
  database: DatabaseSync,
  primaryKey: string | ReadonlyArray<string>,
  pageSize: number,
) => {
  const items: Array<string> = [];

  for await (const page of sqliteSource({ database })
    .table("items", { primaryKey, pageSize })
    .load({
      lastValue: undefined,
      resumeFrom: undefined,
      signal: new AbortController().signal,
      setEstimatedTotal: () => {},
    })) {
    for (const item of Array.isArray(page) ? page : [page]) {
      items.push(
        Predicate.hasProperty(item, POSITION)
          ? `position ${String(item[POSITION])}`
          : `row ${Predicate.hasProperty(item, "id") ? String(item.id) : "?"}`,
      );
    }
  }

  return items;
};

describe("a sqlite table that is read", () => {
  it.effect.prop(
    "yields its rows in key order with a position after each full page and none after a short one, for a primary key given as a name or a list",
    [
      Schema.Array(intBetween(1, 40)).check(Schema.isMaxLength(12)),
      intBetween(1, 4),
      Schema.Literals(["name", "list"]),
    ],
    ([unsorted, pageSize, spelling]) =>
      Effect.promise(async () => {
        const database = new DatabaseSync(":memory:");
        const ids = [...new Set(unsorted)].toSorted((left, right) => left - right);

        database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");

        for (const id of ids) {
          database.prepare("INSERT INTO items VALUES (?)").run(id);
        }

        const items = await loaded(database, spelling === "name" ? "id" : ["id"], pageSize);

        database.close();

        expect(items).toStrictEqual(
          ids.flatMap((id, index) => [
            `row ${id}`,
            ...((index + 1) % pageSize === 0
              ? [`position ${JSON.stringify({ version: 1, after: [id] })}`]
              : []),
          ]),
        );
      }),
  );

  it.effect.prop(
    "may have any name and any column names, quotes and spaces included",
    [
      Schema.Literals(['we"ird', "a b", "select", "t;--", "'quoted'"]),
      Schema.Literals(['i"d', "from", "a b"]),
      intBetween(0, 5),
    ],
    ([table, column, count]) =>
      Effect.promise(async () => {
        const database = new DatabaseSync(":memory:");

        database.exec(`CREATE TABLE ${quoted(table)} (${quoted(column)} INTEGER PRIMARY KEY)`);

        for (let id = 1; id <= count; id += 1) {
          database.prepare(`INSERT INTO ${quoted(table)} VALUES (?)`).run(id);
        }

        const destination = memory();

        await datatap({ destination }).run(
          sqliteSource({ database }).table(table, {
            primaryKey: column,
            pageSize: 2,
            table: "copy",
          }),
        );

        expect(destination.tables().length === 0 ? 0 : destination.rows("copy").length).toBe(count);
        database.close();
      }),
  );

  it.effect.prop(
    "without a primary key is read whole, from the cursor's start when it has one",
    [Schema.Array(intBetween(0, 9)).check(Schema.isMaxLength(8)), intBetween(0, 9)],
    ([values, start]) =>
      Effect.promise(async () => {
        const database = new DatabaseSync(":memory:");

        database.exec("CREATE TABLE t (n INTEGER, tag TEXT)");

        for (const [index, value] of values.entries()) {
          database.prepare("INSERT INTO t VALUES (?, ?)").run(value, `row${index}`);
        }

        const destination = memory();

        await datatap({ destination }).run(
          sqliteSource({ database }).table("t", { cursor: { field: "n", start } }),
        );

        const expected = values.flatMap((value, index) => (value >= start ? [`row${index}`] : []));

        expect(
          destination.tables().length === 0
            ? []
            : destination
                .rows("t")
                .map((row) => String(row["tag"]))
                .toSorted(),
        ).toStrictEqual(expected.toSorted());
        database.close();
      }),
  );
});
