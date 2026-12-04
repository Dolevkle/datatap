import type { TableSchema } from "@datatap/core";
import { addColumn, createStateTable, createTable, readState, writeRows } from "@datatap/sql";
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

  it("adds columns with native types", () => {
    expect(
      addColumn(duckdbDialect, tickets, { name: "score", type: "double", primaryKey: false }).sql,
    ).toBe('ALTER TABLE "tickets" ADD COLUMN "score" DOUBLE');
    expect(
      addColumn(duckdbDialect, tickets, { name: "at", type: "timestamp", primaryKey: false }).sql,
    ).toBe('ALTER TABLE "tickets" ADD COLUMN "at" TIMESTAMPTZ');
    expect(
      addColumn(duckdbDialect, tickets, { name: "note", type: "text", primaryKey: false }).sql,
    ).toBe('ALTER TABLE "tickets" ADD COLUMN "note" VARCHAR');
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
