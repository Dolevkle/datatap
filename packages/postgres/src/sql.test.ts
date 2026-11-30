import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "vite-plus/test";

import { identifier, quote } from "./identifiers.ts";
import { addColumnsSql, batches, createTableSql, rowValues, writeRowsSql } from "./sql.ts";

const tickets: TableSchema = {
  name: "tickets",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "done", type: "bool", primaryKey: false },
    { name: "meta", type: "json", primaryKey: false },
  ],
};

describe("identifiers", () => {
  it("keeps names up to 63 characters and quotes them", () => {
    expect(identifier("a".repeat(63))).toBe("a".repeat(63));
    expect(quote('we"ird')).toBe('"we""ird"');
  });

  it("shortens longer names to 63 characters with a stable hash suffix", () => {
    const long = "x".repeat(80);

    expect(identifier(long)).toHaveLength(63);
    expect(identifier(long)).toBe(identifier(long));
    expect(identifier(long)).not.toBe(identifier(`${"x".repeat(79)}y`));
  });

  it("measures the 63 limit in UTF-8 bytes, not characters", () => {
    const cyrillic = "я".repeat(40);
    const shortened = identifier(cyrillic);

    expect(identifier("я".repeat(31))).toBe("я".repeat(31));
    expect(new TextEncoder().encode(shortened).length).toBeLessThanOrEqual(63);
    expect(shortened).toBe(`${"я".repeat(27)}_${shortened.slice(-8)}`);
    expect(shortened).not.toBe(identifier(`${"я".repeat(39)}ю`));
  });
});

describe("SQL generation", () => {
  it("creates tables with native types and a key only for merge", () => {
    expect(createTableSql("app", tickets)).toBe(
      'CREATE TABLE "app"."tickets" ("id" bigint, "done" boolean, "meta" jsonb, PRIMARY KEY ("id"))',
    );
    expect(createTableSql("app", { ...tickets, writeDisposition: "append" })).toBe(
      'CREATE TABLE "app"."tickets" ("id" bigint, "done" boolean, "meta" jsonb)',
    );
  });

  it("adds several columns in one statement", () => {
    expect(
      addColumnsSql("app", tickets, [
        { name: "at", type: "timestamp", primaryKey: false },
        { name: "score", type: "double", primaryKey: false },
      ]),
    ).toBe(
      'ALTER TABLE "app"."tickets" ADD COLUMN "at" timestamptz, ADD COLUMN "score" double precision',
    );
  });

  it("numbers placeholders across rows and upserts by key", () => {
    expect(writeRowsSql("app", tickets, 2, "upsert")).toBe(
      'INSERT INTO "app"."tickets" ("id", "done", "meta") VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT ("id") DO UPDATE SET "done" = EXCLUDED."done", "meta" = EXCLUDED."meta"',
    );
  });

  it("does nothing on conflict when every column is part of the key", () => {
    const keys: TableSchema = {
      name: "tags",
      writeDisposition: "merge",
      columns: [{ name: "tag", type: "text", primaryKey: true }],
    };

    expect(writeRowsSql("app", keys, 1, "upsert")).toBe(
      'INSERT INTO "app"."tags" ("tag") VALUES ($1) ON CONFLICT ("tag") DO NOTHING',
    );
  });

  it("flattens values in column order with NULL for missing columns", () => {
    expect(
      rowValues(tickets, [
        { done: true, id: 1 },
        { id: 2, meta: "{}" },
      ]),
    ).toStrictEqual([1, true, null, 2, null, "{}"]);
  });

  it("splits rows so a statement stays under 65,535 parameters", () => {
    const rows = Array.from({ length: 50_000 }, (_, id) => ({ id }));
    const sizes = batches(tickets, rows).map((batch) => batch.length);

    expect(sizes).toStrictEqual([21_845, 21_845, 6310]);
  });
});
