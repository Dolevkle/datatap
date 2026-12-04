import type { TableSchema } from "@datatap/core";
import { addColumn, createTable, createStateTable, writeRows } from "@datatap/sql";
import { describe, expect, it } from "vite-plus/test";

import { postgresDialect } from "./dialect.ts";
import { identifier } from "./identifiers.ts";

const dialect = postgresDialect("app");

const tickets: TableSchema = {
  name: "tickets",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "done", type: "bool", primaryKey: false },
    { name: "meta", type: "json", primaryKey: false },
  ],
};

describe("the Postgres dialect", () => {
  it("creates tables in their schema with native types, and a key only for merge", () => {
    expect(createTable(dialect, tickets).sql).toBe(
      'CREATE TABLE "app"."tickets" ("id" bigint NOT NULL, "done" boolean, "meta" jsonb, PRIMARY KEY ("id"))',
    );
    expect(createTable(dialect, { ...tickets, writeDisposition: "append" }).sql).toBe(
      'CREATE TABLE "app"."tickets" ("id" bigint, "done" boolean, "meta" jsonb)',
    );
  });

  it("adds columns with native types", () => {
    expect(
      addColumn(dialect, tickets, { name: "score", type: "double", primaryKey: false }).sql,
    ).toBe('ALTER TABLE "app"."tickets" ADD COLUMN "score" double precision');
    expect(
      addColumn(dialect, tickets, { name: "at", type: "timestamp", primaryKey: false }).sql,
    ).toBe('ALTER TABLE "app"."tickets" ADD COLUMN "at" timestamptz');
  });

  it("keeps its state in jsonb and timestamptz columns of its schema", () => {
    expect(createStateTable(dialect).sql).toBe(
      'CREATE TABLE IF NOT EXISTS "app"."_datatap_state" (table_name text PRIMARY KEY, state jsonb NOT NULL, updated_at timestamptz NOT NULL)',
    );
  });

  it("numbers placeholders across rows and upserts by key", () => {
    expect(
      writeRows(dialect, tickets, [{ id: 1 }, { id: 2, done: true }], "upsert").map(
        ({ sql }) => sql,
      ),
    ).toStrictEqual([
      'INSERT INTO "app"."tickets" ("id", "done", "meta") VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT ("id") DO UPDATE SET "done" = EXCLUDED."done", "meta" = EXCLUDED."meta"',
    ]);
  });

  it("passes booleans and nulls through and flattens values in column order", () => {
    expect(
      writeRows(
        dialect,
        tickets,
        [
          { done: true, id: 1 },
          { id: 2, meta: "{}" },
        ],
        "insert",
      ).flatMap(({ values }) => values),
    ).toStrictEqual([1, true, null, 2, null, "{}"]);
  });

  it("splits rows so a statement stays under 65,535 parameters", () => {
    const rows = Array.from({ length: 50_000 }, (_, id) => ({ id }));

    expect(
      writeRows(dialect, tickets, rows, "insert").map(({ values }) => values.length / 3),
    ).toStrictEqual([21_845, 21_845, 6310]);
  });

  it("keeps the first six fraction digits of a timestamp, the most Postgres stores", () => {
    const events: TableSchema = {
      name: "events",
      writeDisposition: "append",
      columns: [{ name: "at", type: "timestamp", primaryKey: false }],
    };

    expect(
      writeRows(
        dialect,
        events,
        [{ at: "2026-01-02T03:04:05.123456789Z" }, { at: "2026-01-02T03:04:05.12Z" }],
        "insert",
      ).flatMap(({ values }) => values),
    ).toStrictEqual(["2026-01-02T03:04:05.123456Z", "2026-01-02T03:04:05.12Z"]);
  });

  it("shortens schema and table names past 63 bytes, and checks for the state table by the schema name Postgres stores", () => {
    const schema = "s".repeat(80);
    const long = postgresDialect(schema);

    expect(long.table("t".repeat(80))).toBe(
      `"${identifier(schema)}"."${identifier("t".repeat(80))}"`,
    );
    expect(long.stateTableExists.values).toStrictEqual([identifier(schema)]);
  });
});
