import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  DialectSpec,
  RowsSpec,
  TableSpec,
  dialectOf,
  placeholdersIn,
  rowsOf,
  tableOf,
} from "./sql.test-utils.ts";
import { addColumn, createTable, schemaChange, truncate, writeRows } from "./tables.ts";

const Mode = Schema.Literals(["insert", "upsert"]);

const VALUES = " VALUES ";

describe("CREATE TABLE", () => {
  it.prop(
    "declares every column with its type, and a primary key with NOT NULL key columns, typed for keys, only on merge tables",
    [TableSpec, DialectSpec],
    ([spec, dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const { sql, values } = createTable(dialect, table);
      const merges = spec.write === "merge";
      const keys = table.columns.filter(({ primaryKey }) => primaryKey);

      expect(values).toStrictEqual([]);
      expect(sql.startsWith(`CREATE TABLE ${dialect.table(table.name)} (`)).toBe(true);
      expect(sql.endsWith(")")).toBe(true);
      expect(sql.includes("PRIMARY KEY")).toBe(merges);
      expect(
        sql.endsWith(
          `, PRIMARY KEY (${keys.map(({ name }) => dialect.identifier(name)).join(", ")}))`,
        ),
      ).toBe(merges);

      for (const column of table.columns) {
        const types = merges && column.primaryKey ? dialect.keyTypes : dialect.types;
        const declared = `${dialect.identifier(column.name)} ${types[column.type]}`;

        expect(sql).toContain(declared);
        expect(sql.includes(`${declared} NOT NULL`)).toBe(merges && column.primaryKey);
      }
    },
  );

  it.prop(
    "creates a temporary table with the same columns when asked to",
    [TableSpec, DialectSpec],
    ([spec, dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const permanent = createTable(dialect, table).sql;

      expect(createTable(dialect, table, { temporary: true }).sql).toBe(
        permanent.replace("CREATE TABLE", "CREATE TEMPORARY TABLE"),
      );
      expect(createTable(dialect, table, { temporary: false }).sql).toBe(permanent);
      expect(permanent.includes("TEMPORARY")).toBe(false);
    },
  );

  it.prop("lists the columns in table order", [TableSpec, DialectSpec], ([spec, dialectSpec]) => {
    const dialect = dialectOf(dialectSpec);
    const table = tableOf(spec);
    const { sql } = createTable(dialect, table);
    const positions = table.columns.map(({ name }) => sql.indexOf(dialect.identifier(name)));

    expect(positions).toStrictEqual(positions.toSorted((left, right) => left - right));
    expect(new Set(positions).size).toBe(positions.length);
  });
});

describe("schema changes", () => {
  it.prop(
    "create a table in one statement and add each new column in a statement of its own",
    [TableSpec, DialectSpec],
    ([spec, dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);

      expect(schemaChange(dialect, { kind: "create-table", table })).toStrictEqual([
        createTable(dialect, table),
      ]);
      expect(
        schemaChange(dialect, { kind: "add-columns", table, columns: table.columns }),
      ).toStrictEqual(table.columns.map((column) => addColumn(dialect, table, column)));
      expect(schemaChange(dialect, { kind: "add-columns", table, columns: [] })).toStrictEqual([]);
    },
  );

  it.prop(
    "add a column to its table with its type, and no key or NOT NULL",
    [TableSpec, DialectSpec],
    ([spec, dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);

      for (const column of table.columns) {
        expect(addColumn(dialect, table, column)).toStrictEqual({
          sql: `ALTER TABLE ${dialect.table(table.name)} ADD COLUMN ${dialect.identifier(column.name)} ${dialect.types[column.type]}`,
          values: [],
        });
      }
    },
  );

  it.prop(
    "truncate a table by deleting its rows",
    [TableSpec, DialectSpec],
    ([spec, dialectSpec]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);

      expect(truncate(dialect, table)).toStrictEqual({
        sql: `DELETE FROM ${dialect.table(table.name)}`,
        values: [],
      });
    },
  );
});

describe("writing rows", () => {
  it.prop(
    "carry every value of every row once, in row and column order, whatever the batching",
    [TableSpec, DialectSpec, RowsSpec, Mode],
    ([spec, dialectSpec, rowsSpec, mode]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const rows = rowsOf(table, rowsSpec);

      expect(writeRows(dialect, table, rows, mode).flatMap(({ values }) => values)).toStrictEqual(
        rows.flatMap((row) =>
          table.columns.map(({ name, type }) => dialect.value(type, row[name])),
        ),
      );
    },
  );

  it.prop(
    "split rows into batches that fit the parameter limit, all full but the last",
    [TableSpec, DialectSpec, RowsSpec, Mode],
    ([spec, dialectSpec, rowsSpec, mode]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const rows = rowsOf(table, rowsSpec);
      const statements = writeRows(dialect, table, rows, mode);
      const width = table.columns.length;
      const perStatement = Math.max(1, Math.floor(dialectSpec.maxParameters / width));
      const lastRows = rows.length - (statements.length - 1) * perStatement;

      expect(statements).toHaveLength(Math.ceil(rows.length / perStatement));

      statements.forEach(({ values }, index) => {
        expect(values.length % width).toBe(0);
        expect(values.length / width).toBe(
          index === statements.length - 1 ? lastRows : perStatement,
        );
        expect(values.length).toBeLessThanOrEqual(Math.max(dialectSpec.maxParameters, width));
      });
    },
  );

  it.prop(
    "number one placeholder per value, in order, grouped into one tuple per row",
    [TableSpec, DialectSpec, RowsSpec, Mode],
    ([spec, dialectSpec, rowsSpec, mode]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const rows = rowsOf(table, rowsSpec);
      const width = table.columns.length;
      const names = table.columns.map(({ name }) => dialect.identifier(name)).join(", ");

      for (const { sql, values } of writeRows(dialect, table, rows, mode)) {
        const placeholders = placeholdersIn(sql);
        const afterValues = sql.slice(sql.indexOf(VALUES) + VALUES.length);
        const tuples = afterValues.split(" UPSERT[")[0]?.split("), (") ?? [];

        expect(sql.startsWith(`INSERT INTO ${dialect.table(table.name)} (${names}) VALUES (`)).toBe(
          true,
        );
        expect(placeholders).toStrictEqual(
          values.map((_, index) => dialect.placeholder(index + 1)),
        );
        expect(tuples).toHaveLength(values.length / width);

        for (const tuple of tuples) {
          expect(placeholdersIn(tuple)).toHaveLength(width);
        }
      }
    },
  );

  it.prop(
    "write nothing for no rows",
    [TableSpec, DialectSpec, Mode],
    ([spec, dialectSpec, mode]) => {
      expect(writeRows(dialectOf(dialectSpec), tableOf(spec), [], mode)).toStrictEqual([]);
    },
  );

  it.prop(
    "resolve a conflict on the key columns only when upserting, updating every other column",
    [TableSpec, DialectSpec, RowsSpec, Mode],
    ([spec, dialectSpec, rowsSpec, mode]) => {
      const dialect = dialectOf(dialectSpec);
      const table = tableOf(spec);
      const rows = rowsOf(table, { ...rowsSpec, count: Math.max(rowsSpec.count, 1) });
      const keys = table.columns.filter(({ primaryKey }) => primaryKey);
      const others = table.columns.filter(({ primaryKey }) => !primaryKey);
      const conflict = dialect.onConflict(
        keys.map(({ name }) => dialect.identifier(name)),
        others.map(({ name }) => dialect.identifier(name)),
      );

      for (const { sql } of writeRows(dialect, table, rows, mode)) {
        expect(sql.includes(" UPSERT[")).toBe(mode === "upsert");
        expect(sql.endsWith(`)${conflict}`)).toBe(mode === "upsert");
      }
    },
  );
});
