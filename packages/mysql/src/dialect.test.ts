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

import { datetimeOf, mysqlDialect } from "./dialect.ts";
import { identifier } from "./identifiers.ts";

const dialect = mysqlDialect("app");

const tickets: TableSchema = {
  name: "tickets",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "done", type: "bool", primaryKey: false },
    { name: "meta", type: "json", primaryKey: false },
  ],
};

describe("the MySQL dialect", () => {
  it("creates tables in their database with native types, and a key only for merge", () => {
    expect(createTable(dialect, tickets).sql).toBe(
      "CREATE TABLE `app`.`tickets` (`id` BIGINT NOT NULL, `done` BOOLEAN, `meta` JSON, PRIMARY KEY (`id`))",
    );
    expect(createTable(dialect, { ...tickets, writeDisposition: "append" }).sql).toBe(
      "CREATE TABLE `app`.`tickets` (`id` BIGINT, `done` BOOLEAN, `meta` JSON)",
    );
  });

  it("gives a text key a length and a binary collation, because MySQL cannot index LONGTEXT", () => {
    const labels: TableSchema = {
      name: "labels",
      writeDisposition: "merge",
      columns: [
        { name: "name", type: "text", primaryKey: true },
        { name: "note", type: "text", primaryKey: false },
      ],
    };

    expect(createTable(dialect, labels).sql).toBe(
      "CREATE TABLE `app`.`labels` (`name` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL, `note` LONGTEXT CHARACTER SET utf8mb4, PRIMARY KEY (`name`))",
    );
  });

  it("builds a temporary table with the same columns", () => {
    expect(createTable(dialect, tickets, { temporary: true }).sql).toBe(
      "CREATE TEMPORARY TABLE `app`.`tickets` (`id` BIGINT NOT NULL, `done` BOOLEAN, `meta` JSON, PRIMARY KEY (`id`))",
    );
  });

  it("keeps its state in LONGTEXT and DATETIME(6) columns of its database", () => {
    expect(createStateTable(dialect).sql).toBe(
      "CREATE TABLE IF NOT EXISTS `app`.`_datatap_state` (table_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PRIMARY KEY, state LONGTEXT CHARACTER SET utf8mb4 NOT NULL, updated_at DATETIME(6) NOT NULL)",
    );
  });

  it("reads its state without a cast and upserts it by table name", () => {
    expect(readState(dialect, "tickets")).toStrictEqual({
      sql: "SELECT state AS state FROM `app`.`_datatap_state` WHERE table_name = ?",
      values: ["tickets"],
    });
    expect(writeState(dialect, "tickets", "{}", "2026-01-02 03:04:05.000000")).toStrictEqual({
      sql: "INSERT INTO `app`.`_datatap_state` (table_name, state, updated_at) VALUES (?, ?, ?) AS new ON DUPLICATE KEY UPDATE state = new.state, updated_at = new.updated_at",
      values: ["tickets", "{}", "2026-01-02 03:04:05.000000"],
    });
  });

  it("sorts a cursor column without NULLS FIRST, which MySQL does by default", () => {
    expect(
      pageStatement(
        dialect,
        readPlan("tickets", { primaryKey: ["id"], cursorField: "at", pageSize: 5 }),
        { kind: "start" },
      ).sql,
    ).toBe("SELECT * FROM `app`.`tickets` ORDER BY `at`, `id` LIMIT 5");
  });

  it("uses question marks and upserts by key", () => {
    expect(
      writeRows(dialect, tickets, [{ id: 1 }, { id: 2, done: true }], "upsert").map(
        ({ sql }) => sql,
      ),
    ).toStrictEqual([
      "INSERT INTO `app`.`tickets` (`id`, `done`, `meta`) VALUES (?, ?, ?), (?, ?, ?) AS new ON DUPLICATE KEY UPDATE `done` = new.`done`, `meta` = new.`meta`",
    ]);
  });

  it("rewrites a key-only upsert so it keeps the stored row", () => {
    const keys: TableSchema = {
      name: "keys",
      writeDisposition: "merge",
      columns: [{ name: "id", type: "bigint", primaryKey: true }],
    };

    expect(writeRows(dialect, keys, [{ id: 1 }], "upsert").map(({ sql }) => sql)).toStrictEqual([
      "INSERT INTO `app`.`keys` (`id`) VALUES (?) AS new ON DUPLICATE KEY UPDATE `id` = new.`id`",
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

  it("splits rows so a statement stays under 10,000 parameters", () => {
    const rows = Array.from({ length: 10_000 }, (_, id) => ({ id }));

    expect(
      writeRows(dialect, tickets, rows, "insert").map(({ values }) => values.length / 3),
    ).toStrictEqual([3333, 3333, 3333, 1]);
  });

  it("writes a timestamp as a UTC DATETIME(6) literal, keeping the first six fraction digits", () => {
    const events: TableSchema = {
      name: "events",
      writeDisposition: "append",
      columns: [{ name: "at", type: "timestamp", primaryKey: false }],
    };

    expect(
      writeRows(
        dialect,
        events,
        [
          { at: "2026-01-02T03:04:05.123456789Z" },
          { at: "2026-01-02T03:04:05.12Z" },
          { at: "2026-01-02T05:04:05+02:00" },
        ],
        "insert",
      ).flatMap(({ values }) => values),
    ).toStrictEqual([
      "2026-01-02 03:04:05.123456",
      "2026-01-02 03:04:05.120000",
      "2026-01-02 03:04:05.000000",
    ]);
  });

  it("leaves a value that is not a timestamp as it is", () => {
    expect(datetimeOf("not a time")).toBe("not a time");
  });

  it("rewrites a string only in a timestamp column, and binds a missing value as NULL", () => {
    const offset = "2026-01-02T05:04:05+02:00";

    expect([
      dialect.value("timestamp", offset),
      dialect.value("text", offset),
      dialect.value("timestamp", undefined),
      dialect.value("timestamp", null),
    ]).toStrictEqual(["2026-01-02 03:04:05.000000", offset, null, null]);
  });

  it("shortens database and table names past 64 characters, and checks for the state table by the database name MySQL stores", () => {
    const database = "s".repeat(80);
    const long = mysqlDialect(database);

    expect(long.table("t".repeat(80))).toBe(
      `\`${identifier(database)}\`.\`${identifier("t".repeat(80))}\``,
    );
    expect(long.stateTableExists.values).toStrictEqual([identifier(database)]);
  });
});
