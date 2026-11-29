import type { ColumnSchema, ColumnType, Row, TableSchema } from "@datatap/core";
import type { SQLInputValue } from "node:sqlite";

import { toUtcTimestamp } from "./timestamp.ts";

const SQLITE_TYPES = {
  text: "TEXT",
  bigint: "INTEGER",
  double: "REAL",
  bool: "INTEGER",
  timestamp: "TEXT",
  json: "TEXT",
} as const satisfies Record<ColumnType, string>;

export const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const definition = (column: ColumnSchema) => `${quote(column.name)} ${SQLITE_TYPES[column.type]}`;

const keyedDefinition = (column: ColumnSchema) =>
  column.primaryKey ? `${definition(column)} NOT NULL` : definition(column);

const keyColumns = (table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey).map(({ name }) => quote(name));

export const createTableSql = (table: TableSchema) => {
  const keys = keyColumns(table);
  const parts =
    table.writeDisposition === "merge" && keys.length > 0
      ? [...table.columns.map(keyedDefinition), `PRIMARY KEY (${keys.join(", ")})`]
      : table.columns.map(definition);

  return `CREATE TABLE ${quote(table.name)} (${parts.join(", ")})`;
};

export const addColumnSql = (table: TableSchema, column: ColumnSchema) =>
  `ALTER TABLE ${quote(table.name)} ADD COLUMN ${definition(column)}`;

export const writeRowsSql = (table: TableSchema, mode: "insert" | "upsert") => {
  const columns = table.columns.map(({ name }) => quote(name));
  const insert = `INSERT INTO ${quote(table.name)} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;

  if (mode === "insert") {
    return insert;
  }

  const updates = table.columns
    .filter((column) => !column.primaryKey)
    .map(({ name }) => `${quote(name)} = excluded.${quote(name)}`);
  const action = updates.length > 0 ? `DO UPDATE SET ${updates.join(", ")}` : "DO NOTHING";

  return `${insert} ON CONFLICT (${keyColumns(table).join(", ")}) ${action}`;
};

export const toSqlValues = (table: TableSchema, row: Row): Array<SQLInputValue> =>
  table.columns.map(({ name, type }) => {
    const value = row[name] ?? null;

    if (typeof value === "boolean") {
      return value ? 1 : 0;
    }

    if (type === "timestamp" && typeof value === "string") {
      return toUtcTimestamp(value);
    }

    return value;
  });
