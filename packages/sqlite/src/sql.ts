import type {
  ColumnSchema,
  ColumnType,
  DatabaseSchema,
  DriverType,
  Row,
  TableSchema,
} from "@datatap/core";
import type { SQLInputValue } from "node:sqlite";

import { toUtcTimestamp } from "./timestamp.ts";

const SQLITE_TYPES = {
  text: { sqlType: "TEXT", driverType: "string" },
  bigint: { sqlType: "INTEGER", driverType: "number" },
  double: { sqlType: "REAL", driverType: "number" },
  bool: { sqlType: "INTEGER", driverType: "number" },
  timestamp: { sqlType: "TEXT", driverType: "string" },
  json: { sqlType: "TEXT", driverType: "string" },
} as const satisfies Record<
  ColumnType,
  { readonly sqlType: string; readonly driverType: DriverType }
>;

export const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const definition = (column: ColumnSchema) =>
  `${quote(column.name)} ${SQLITE_TYPES[column.type].sqlType}`;

const keyedDefinition = (column: ColumnSchema) =>
  column.primaryKey ? `${definition(column)} NOT NULL` : definition(column);

const keyColumns = (table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey).map(({ name }) => quote(name));

const hasPrimaryKey = (table: TableSchema) =>
  table.writeDisposition === "merge" && table.columns.some((column) => column.primaryKey);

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

export const describeTables = (tables: ReadonlyArray<TableSchema>): DatabaseSchema => ({
  dialect: "sqlite",
  namespace: undefined,
  tables: tables.map((table) => ({
    name: table.name,
    columns: table.columns.map((column) => ({
      name: column.name,
      type: column.type,
      ...SQLITE_TYPES[column.type],
      primaryKey: hasPrimaryKey(table) && column.primaryKey,
    })),
  })),
});
