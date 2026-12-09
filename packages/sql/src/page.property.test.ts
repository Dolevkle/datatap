import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { keyOf, pageStatement } from "./page.ts";
import { readPlan } from "./plan.ts";
import type { KeyValue } from "./plan.ts";
import type { SourceValue } from "./reader.ts";
import { dialectOf, DialectSpec, placeholdersIn } from "./sql.test-utils.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Column = Schema.Literals(["id", "tenant", "updated_at", 'we"ird']);

const Key = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.BigInt]);

const PlanSpec = Schema.Struct({
  primaryKey: Schema.Array(Column).check(Schema.isMaxLength(3)),
  cursor: Schema.UndefinedOr(Column),
  pageSize: intBetween(1, 5000),
});

const planOf = ({ primaryKey, cursor, pageSize }: typeof PlanSpec.Type) =>
  readPlan("orders", { primaryKey, cursorField: cursor, pageSize });

const keyFor = (width: number, seeds: ReadonlyArray<KeyValue>) =>
  Array.from({ length: width }, (_, index) => seeds[index % seeds.length] ?? 0);

describe("readPlan", () => {
  it.prop(
    "orders by the cursor first, then the primary key, each column once",
    [PlanSpec],
    ([spec]) => {
      const plan = planOf(spec);
      const expected = [
        ...new Set([...(spec.cursor === undefined ? [] : [spec.cursor]), ...spec.primaryKey]),
      ];

      expect(plan.orderKey).toStrictEqual(expected);
      expect(plan.cursorField).toBe(spec.cursor);
      expect(plan.paged).toBe(spec.primaryKey.length > 0);
      expect(plan.pageSize).toBe(spec.pageSize);
      expect(plan.table).toBe("orders");
    },
  );
});

describe("pageStatement", () => {
  it.prop(
    "reads the table with every value bound, the order key in ORDER BY, and the page size inlined only when paged",
    [PlanSpec, DialectSpec, Schema.Array(Key).check(Schema.isMinLength(1))],
    ([spec, dialectSpec, seeds]) => {
      const dialect = dialectOf(dialectSpec);
      const plan = planOf(spec);
      const { sql, values } = pageStatement(dialect, plan, {
        kind: "after",
        key: keyFor(plan.orderKey.length, seeds),
      });
      const order = plan.orderKey.map((column, index) =>
        index === 0 && column === spec.cursor
          ? dialect.nullsFirst(dialect.identifier(column))
          : dialect.identifier(column),
      );
      const width = plan.orderKey.length;

      expect(sql.startsWith(`SELECT * FROM ${dialect.table("orders")}`)).toBe(true);
      expect(sql.includes(" ORDER BY ")).toBe(width > 0);
      expect(sql.includes(`ORDER BY ${order.join(", ")}`)).toBe(width > 0);
      expect(sql.endsWith(` LIMIT ${spec.pageSize}`)).toBe(plan.paged);
      expect(sql.includes("LIMIT")).toBe(plan.paged);
      expect(sql.includes("FIRST<")).toBe(spec.cursor !== undefined);
      expect(placeholdersIn(sql)).toHaveLength(values.length);
      expect(values).toHaveLength((width * (width + 1)) / 2);
    },
  );

  it.prop(
    "continues after a key with one disjunct per key value, each comparing the equal prefix and then the next column",
    [PlanSpec, DialectSpec, Schema.Array(Key).check(Schema.isMinLength(1)), intBetween(0, 3)],
    ([spec, dialectSpec, seeds, shorter]) => {
      const dialect = dialectOf(dialectSpec);
      const plan = planOf(spec);
      const key = keyFor(Math.max(0, plan.orderKey.length - shorter), seeds);
      const columns = plan.orderKey.slice(0, key.length);
      const { sql, values } = pageStatement(dialect, plan, { kind: "after", key });
      let counter = 0;
      const place = () => {
        counter += 1;

        return dialect.placeholder(counter);
      };
      const disjuncts = columns.map((column, last) => {
        const equal = columns
          .slice(0, last)
          .map((before) => `${dialect.identifier(before)} = ${place()}`);

        return `(${[...equal, `${dialect.identifier(column)} > ${place()}`].join(" AND ")})`;
      });

      expect(sql.includes(" WHERE ")).toBe(key.length > 0);
      expect(key.length === 0 || sql.includes(` WHERE ${disjuncts.join(" OR ")}`)).toBe(true);
      expect(values).toStrictEqual(key.flatMap((value, last) => [...key.slice(0, last), value]));
    },
  );

  it.prop(
    "sorts NULLs first only on the first order key column, and only when that is the cursor",
    [DialectSpec],
    ([dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const second = pageStatement(
        dialect,
        { table: "t", cursorField: "b", orderKey: ["a", "b"], paged: true, pageSize: 2 },
        { kind: "start" },
      );
      const first = pageStatement(
        dialect,
        { table: "t", cursorField: "a", orderKey: ["a", "b"], paged: true, pageSize: 2 },
        { kind: "start" },
      );

      expect(second.sql.includes("FIRST<")).toBe(false);
      expect(
        first.sql.includes(
          `${dialect.nullsFirst(dialect.identifier("a"))}, ${dialect.identifier("b")} LIMIT`,
        ),
      ).toBe(true);
    },
  );

  it.prop(
    "starts from a cursor value with one bound parameter, and from the start with none",
    [PlanSpec, DialectSpec, Schema.Union([Schema.String, Schema.Finite])],
    ([spec, dialectSpec, value]) => {
      const dialect = dialectOf(dialectSpec);
      const plan = planOf(spec);
      const from = pageStatement(dialect, plan, { kind: "from", value });
      const start = pageStatement(dialect, plan, { kind: "start" });
      const lower =
        spec.cursor === undefined
          ? undefined
          : ` WHERE ${dialect.identifier(spec.cursor)} >= ${dialect.placeholder(1)}`;

      expect(start.values).toStrictEqual([]);
      expect(start.sql.includes("WHERE")).toBe(false);
      expect(from.values).toStrictEqual(spec.cursor === undefined ? [] : [value]);
      expect(lower === undefined ? !from.sql.includes("WHERE") : from.sql.includes(lower)).toBe(
        true,
      );
    },
  );
});

const FiniteKey = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.BigInt]);

const abc = (width: number) =>
  readPlan("orders", {
    primaryKey: ["a", "b", "c"].slice(0, width),
    cursorField: undefined,
    pageSize: 2,
  });

describe("keyOf", () => {
  it.prop(
    "reads the order key columns of a row in order",
    [Schema.Array(FiniteKey).check(Schema.isMinLength(1), Schema.isMaxLength(3))],
    ([seeds]) => {
      const plan = abc(seeds.length);
      const row: Record<string, KeyValue> = {};

      for (const [index, column] of plan.orderKey.entries()) {
        row[column] = seeds[index] ?? 0;
      }

      expect(keyOf(plan, row)).toStrictEqual({ kind: "key", key: seeds });
    },
  );

  it.prop(
    "names the first order key column that is missing, NULL, not finite or not a plain value",
    [intBetween(0, 2), Schema.Literals(["null", "missing", "object", "array", "NaN", "Infinity"])],
    ([broken, how]) => {
      const plan = abc(3);
      const bad = {
        null: null,
        missing: null,
        object: { x: 1 },
        array: [1],
        NaN: Number.NaN,
        Infinity: Number.POSITIVE_INFINITY,
      }[how];
      const row: Record<string, SourceValue> = {};

      for (const [index, column] of plan.orderKey.entries()) {
        if (index !== broken) {
          row[column] = index;
        } else if (how !== "missing") {
          row[column] = bad;
        }
      }

      expect(keyOf(plan, row)).toStrictEqual({ kind: "invalid", column: plan.orderKey[broken] });
    },
  );
});
