import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "vite-plus/test";

import { addColumnSql, createTableSql, quote, toSqlValues, writeRowsSql } from "./sql.ts";

const events: TableSchema = {
  name: "events",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "done", type: "bool", primaryKey: false },
  ],
};

describe("SQL generation", () => {
  it("quotes identifiers and escapes embedded quotes", () => {
    expect(quote('we"ird')).toBe('"we""ird"');
  });

  it("adds a non-null primary key only to merge tables", () => {
    expect(createTableSql(events)).toBe(
      'CREATE TABLE "events" ("id" INTEGER NOT NULL, "done" INTEGER, PRIMARY KEY ("id"))',
    );
    expect(createTableSql({ ...events, writeDisposition: "append" })).toBe(
      'CREATE TABLE "events" ("id" INTEGER, "done" INTEGER)',
    );
  });

  it("adds columns one at a time", () => {
    expect(addColumnSql(events, { name: "note", type: "text", primaryKey: false })).toBe(
      'ALTER TABLE "events" ADD COLUMN "note" TEXT',
    );
  });

  it("upserts by primary key", () => {
    expect(writeRowsSql(events, "upsert")).toBe(
      'INSERT INTO "events" ("id", "done") VALUES (?, ?) ON CONFLICT ("id") DO UPDATE SET "done" = excluded."done"',
    );
  });

  it("does nothing on conflict when every column is part of the key", () => {
    const keysOnly: TableSchema = {
      name: "events",
      writeDisposition: "merge",
      columns: [{ name: "id", type: "bigint", primaryKey: true }],
    };

    expect(writeRowsSql(keysOnly, "upsert")).toBe(
      'INSERT INTO "events" ("id") VALUES (?) ON CONFLICT ("id") DO NOTHING',
    );
  });

  it("orders values by column and stores booleans as integers", () => {
    expect(toSqlValues(events, { done: true, id: 3 })).toStrictEqual([3, 1]);
    expect(toSqlValues(events, { id: 4, done: false })).toStrictEqual([4, 0]);
    expect(toSqlValues(events, { id: 5 })).toStrictEqual([5, null]);
  });

  it("stores timestamps in UTC and keeps text verbatim", () => {
    const logs: TableSchema = {
      name: "logs",
      writeDisposition: "append",
      columns: [
        { name: "at", type: "timestamp", primaryKey: false },
        { name: "note", type: "text", primaryKey: false },
      ],
    };

    expect(
      toSqlValues(logs, { at: "2026-01-02T03:04:05+02:00", note: "2026-01-02T03:04:05+02:00" }),
    ).toStrictEqual(["2026-01-02T01:04:05.000000Z", "2026-01-02T03:04:05+02:00"]);
  });
});
