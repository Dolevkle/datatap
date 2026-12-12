import type { Row, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { deleteRows } from "./delete.ts";
import type { SqlDialect } from "./dialect.ts";
import {
  DialectSpec,
  RowsSpec,
  TableSpec,
  dialectOf,
  placeholdersIn,
  rowsOf,
  tableOf,
} from "./sql.test-utils.ts";

const IN = " IN (";

const Identifier = Schema.Union([
  Schema.String,
  Schema.Literals(['"', '""', "?", "$1", "a b", "'", "\\", ";--", "é", "日本", "🙂", "IN (", ")"]),
]);

const Identifiers = Schema.Array(Identifier).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(3),
  Schema.makeFilter((names) => new Set(names).size === names.length),
);

const BigKey = Schema.BigInt.check(
  Schema.isBetweenBigInt({ minimum: 2n ** 53n, maximum: 2n ** 63n - 1n }),
);

const keysOf = (table: TableSchema, spec: RowsSpec) => rowsOf(table, spec);

const keyColumnsOf = (table: TableSchema) => table.columns.filter(({ primaryKey }) => primaryKey);

const quoting = (spec: DialectSpec): SqlDialect => ({
  ...dialectOf(spec),
  table: (name) => `"${name.replaceAll('"', '""')}"`,
  identifier: (name) => `"${name.replaceAll('"', '""')}"`,
});

const withoutNames = (sql: string, dialect: SqlDialect, table: TableSchema) =>
  [dialect.table(table.name), ...table.columns.map(({ name }) => dialect.identifier(name))].reduce(
    (text, name) => text.replaceAll(name, "_"),
    sql,
  );

describe("deleting rows", () => {
  it.prop(
    "carry the key columns of every key once, in key and key-column order, whatever the batching",
    [TableSpec, DialectSpec, RowsSpec],
    ([spec, dialectSpec, rowsSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const keys = keysOf(table, rowsSpec);

      expect(deleteRows(dialect, table, keys).flatMap(({ values }) => values)).toStrictEqual(
        keys.flatMap((key) =>
          keyColumnsOf(table).map(({ name, type }) => dialect.value(type, key[name])),
        ),
      );
    },
  );

  it.prop(
    "split keys into batches that fit the parameter limit, all full but the last",
    [TableSpec, DialectSpec, RowsSpec],
    ([spec, dialectSpec, rowsSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const keys = keysOf(table, rowsSpec);
      const statements = deleteRows(dialect, table, keys);
      const width = keyColumnsOf(table).length;
      const perStatement = Math.max(1, Math.floor(dialectSpec.maxParameters / width));
      const lastKeys = keys.length - (statements.length - 1) * perStatement;

      expect(statements).toHaveLength(Math.ceil(keys.length / perStatement));

      statements.forEach(({ values }, index) => {
        expect(values.length % width).toBe(0);
        expect(values.length / width).toBe(
          index === statements.length - 1 ? lastKeys : perStatement,
        );
        expect(values.length).toBeLessThanOrEqual(Math.max(dialectSpec.maxParameters, width));
      });
    },
  );

  it.prop(
    "fill a statement to the parameter limit and start the next one at the key after it",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })), TableSpec],
    ([batches, spec]) => {
      const table = tableOf(spec);
      const width = keyColumnsOf(table).length;
      const dialect = dialectOf({ schema: "", placeholders: "?", maxParameters: width * 3 });
      const keys = keysOf(table, { count: batches * 3 + 1, leaving: "nothing out" });
      const statements = deleteRows(dialect, table, keys);

      expect(statements).toHaveLength(batches + 1);
      expect(statements.map(({ values }) => values.length)).toStrictEqual([
        ...Array.from({ length: batches }, () => width * 3),
        width,
      ]);
    },
  );

  it.prop(
    "number one placeholder per value, in order, grouped into one tuple per key",
    [TableSpec, DialectSpec, RowsSpec],
    ([spec, dialectSpec, rowsSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const keys = keysOf(table, rowsSpec);
      const columns = keyColumnsOf(table);
      const names = columns.map(({ name }) => dialect.identifier(name));
      const width = columns.length;

      for (const { sql, values } of deleteRows(dialect, table, keys)) {
        const head = `DELETE FROM ${dialect.table(table.name)} WHERE ${
          width === 1 ? names.join("") : `(${names.join(", ")})`
        }${IN}`;
        const list = sql.slice(head.length, -1);
        const tuples = width === 1 ? list.split(", ") : list.slice(1, -1).split("), (");

        expect(sql.startsWith(head)).toBe(true);
        expect(sql.endsWith(")")).toBe(true);
        expect(placeholdersIn(list)).toStrictEqual(
          values.map((_, index) => dialect.placeholder(index + 1)),
        );
        expect(tuples).toHaveLength(values.length / width);
        expect(list.includes("(")).toBe(width > 1);

        for (const tuple of tuples) {
          expect(placeholdersIn(tuple)).toHaveLength(width);
        }
      }
    },
  );

  it.prop("delete nothing for no keys", [TableSpec, DialectSpec], ([spec, dialectSpec]) => {
    expect(deleteRows(dialectOf(dialectSpec), tableOf(spec), [])).toStrictEqual([]);
  });

  it.prop(
    "match on key columns only, never on the other columns",
    [TableSpec, DialectSpec, RowsSpec],
    ([spec, dialectSpec, rowsSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const keys = keysOf(table, { ...rowsSpec, count: Math.max(rowsSpec.count, 1) });

      for (const { sql } of deleteRows(dialect, table, keys)) {
        for (const { name, primaryKey } of table.columns) {
          expect(sql.includes(dialect.identifier(name))).toBe(primaryKey);
        }
      }
    },
  );

  it.prop(
    "keep the exact value of a bigint key beyond 2^53 in every position of a composite key",
    [BigKey, BigKey, DialectSpec],
    ([first, second, dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table: TableSchema = {
        name: "ledger",
        writeDisposition: "merge",
        columns: [
          { name: "a", type: "bigint", primaryKey: true },
          { name: "b", type: "bigint", primaryKey: true },
          { name: "note", type: "text", primaryKey: false },
        ],
      };
      const key: Row = { a: first, b: second, note: "ignored" };

      expect(deleteRows(dialect, table, [key]).flatMap(({ values }) => values)).toStrictEqual([
        `bigint:${first}`,
        `bigint:${second}`,
      ]);
    },
  );

  it.prop(
    "quote adversarial table and column names and leave only real placeholders in the statement",
    [Identifier, Identifiers, DialectSpec, RowsSpec],
    ([tableName, names, dialectSpec, rowsSpec]) => {
      const dialect = quoting(dialectSpec);
      const table: TableSchema = {
        name: tableName,
        writeDisposition: "merge",
        columns: [
          ...names.map((name) => ({ name, type: "text" as const, primaryKey: true })),
          { name: `${tableName}?`, type: "text", primaryKey: false },
        ],
      };
      const keys = rowsOf(table, { ...rowsSpec, count: Math.max(rowsSpec.count, 1) });

      for (const statement of deleteRows(dialect, table, keys)) {
        expect(statement.sql).toContain(`DELETE FROM ${dialect.table(tableName)} WHERE `);
        expect(placeholdersIn(withoutNames(statement.sql, dialect, table))).toHaveLength(
          statement.values.length,
        );
        expect(statement.values.every((value) => typeof value === "string")).toBe(true);
      }
    },
  );
});
