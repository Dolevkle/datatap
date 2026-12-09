import type { TableSchema } from "@datatap/core";
import {
  createStateTable,
  createTable,
  pageStatement,
  readPlan,
  readState,
  writeRows,
  writeState,
} from "@datatap/sql";
import { describe, expect, it } from "vite-plus/test";

import { duckdbDialect } from "./dialect.ts";

const tickets: TableSchema = {
  name: "tickets",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "done", type: "bool", primaryKey: false },
    { name: "meta", type: "json", primaryKey: false },
  ],
};

describe("the DuckDB dialect", () => {
  it("creates tables with native types, and a key only for merge", () => {
    expect(createTable(duckdbDialect, tickets).sql).toBe(
      'CREATE TABLE "tickets" ("id" BIGINT NOT NULL, "done" BOOLEAN, "meta" JSON, PRIMARY KEY ("id"))',
    );
    expect(createTable(duckdbDialect, { ...tickets, writeDisposition: "append" }).sql).toBe(
      'CREATE TABLE "tickets" ("id" BIGINT, "done" BOOLEAN, "meta" JSON)',
    );
  });

  it("keeps its state in JSON and TIMESTAMPTZ columns", () => {
    expect(createStateTable(duckdbDialect).sql).toBe(
      'CREATE TABLE IF NOT EXISTS "_datatap_state" (table_name VARCHAR PRIMARY KEY, state JSON NOT NULL, updated_at TIMESTAMPTZ NOT NULL)',
    );
    expect(readState(duckdbDialect, "tickets")).toStrictEqual({
      sql: 'SELECT CAST(state AS TEXT) AS state FROM "_datatap_state" WHERE table_name = ?',
      values: ["tickets"],
    });
  });

  it("upserts its state row by table name", () => {
    expect(writeState(duckdbDialect, "tickets", "{}", "2026-01-02T03:04:05.000Z")).toStrictEqual({
      sql: 'INSERT INTO "_datatap_state" (table_name, state, updated_at) VALUES (?, ?, ?) ON CONFLICT (table_name) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at',
      values: ["tickets", "{}", "2026-01-02T03:04:05.000Z"],
    });
  });

  it("sorts a cursor column NULLS FIRST", () => {
    expect(
      pageStatement(
        duckdbDialect,
        readPlan("tickets", { primaryKey: ["id"], cursorField: "at", pageSize: 5 }),
        { kind: "start" },
      ).sql,
    ).toBe('SELECT * FROM "tickets" ORDER BY "at" NULLS FIRST, "id" LIMIT 5');
  });

  it("uses question marks and upserts by key", () => {
    expect(
      writeRows(duckdbDialect, tickets, [{ id: 1 }, { id: 2, done: true }], "upsert").map(
        ({ sql }) => sql,
      ),
    ).toStrictEqual([
      'INSERT INTO "tickets" ("id", "done", "meta") VALUES (?, ?, ?), (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "done" = EXCLUDED."done", "meta" = EXCLUDED."meta"',
    ]);
  });

  it("passes booleans, bigints and nulls through in column order", () => {
    expect(
      writeRows(
        duckdbDialect,
        tickets,
        [
          { id: 9_007_199_254_740_993n, done: false },
          { id: 2, meta: "[1]" },
        ],
        "insert",
      ).flatMap(({ values }) => values),
    ).toStrictEqual([9_007_199_254_740_993n, false, null, 2, null, "[1]"]);
  });

  it("looks for its state table in the current database and schema", () => {
    expect(duckdbDialect.stateTableExists.sql).toContain("current_database()");
    expect(duckdbDialect.stateTableExists.sql).toContain("current_schema()");
    expect(duckdbDialect.stateTableExists.values).toStrictEqual([]);
  });
});
