import type { ColumnType, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { createTable } from "@datatap/sql";
import { Schema } from "effect";
import { DatabaseSync } from "node:sqlite";

import { sqliteDialect } from "./dialect.ts";

const Type = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  keys: Schema.Array(Type).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  others: Schema.Array(Type).check(Schema.isMaxLength(2)),
});

type Scenario = typeof Scenario.Type;

const SAMPLE: Readonly<Record<ColumnType, string | number>> = {
  text: "x",
  bigint: 1,
  double: 1.5,
  bool: 1,
  timestamp: "2026-01-01T00:00:00.000000Z",
  json: "{}",
};

const tableOf = (scenario: Scenario): TableSchema => ({
  name: "t",
  writeDisposition: scenario.write,
  columns: [
    ...scenario.keys.map((type, index) => ({ name: `k${index}`, type, primaryKey: true })),
    ...scenario.others.map((type, index) => ({ name: `o${index}`, type, primaryKey: false })),
  ],
});

const nullsStoredIn = (table: TableSchema, column: string) => {
  const database = new DatabaseSync(":memory:");

  database.exec(createTable(sqliteDialect, table).sql);

  const names = table.columns.map(({ name }) => sqliteDialect.identifier(name));
  const values = table.columns.map(({ name, type }) => (name === column ? null : SAMPLE[type]));

  try {
    database
      .prepare(`INSERT INTO t (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...values);
  } catch {
    database.close();

    return 0;
  }

  const row = database
    .prepare(`SELECT count(*) AS n FROM t WHERE ${sqliteDialect.identifier(column)} IS NULL`)
    .get();

  database.close();

  return Number(row?.["n"]);
};

describe("sqlite tables", () => {
  it.prop(
    "never store NULL in a key column of a merge table, and store it in every other column",
    [Scenario],
    ([scenario]) => {
      const table = tableOf(scenario);

      expect(
        Object.fromEntries(table.columns.map(({ name }) => [name, nullsStoredIn(table, name)])),
      ).toStrictEqual(
        Object.fromEntries(
          table.columns.map(({ name, primaryKey }) => [
            name,
            primaryKey && scenario.write === "merge" ? 0 : 1,
          ]),
        ),
      );
    },
    { arbitrary: { runs: 200, size: 30 } },
  );
});
