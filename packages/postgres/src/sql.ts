import type { ColumnSchema, ColumnType, Row, TableSchema } from "@datatap/core";

import { quote } from "./identifiers.ts";

const POSTGRES_TYPES = {
  text: "text",
  bigint: "bigint",
  double: "double precision",
  bool: "boolean",
  timestamp: "timestamptz",
  json: "jsonb",
} as const satisfies Record<ColumnType, string>;

const MAX_PARAMETERS = 65_535;

const qualified = (schema: string, table: string) => `${quote(schema)}.${quote(table)}`;

const definition = (column: ColumnSchema) => `${quote(column.name)} ${POSTGRES_TYPES[column.type]}`;

const keyColumns = (table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey).map(({ name }) => quote(name));

export const createTableSql = (schema: string, table: TableSchema) => {
  const constraint =
    table.writeDisposition === "merge" ? [`PRIMARY KEY (${keyColumns(table).join(", ")})`] : [];
  const parts = [...table.columns.map(definition), ...constraint];

  return `CREATE TABLE ${qualified(schema, table.name)} (${parts.join(", ")})`;
};

export const addColumnsSql = (
  schema: string,
  table: TableSchema,
  columns: ReadonlyArray<ColumnSchema>,
) => {
  const additions = columns.map((column) => `ADD COLUMN ${definition(column)}`);

  return `ALTER TABLE ${qualified(schema, table.name)} ${additions.join(", ")}`;
};

export const writeRowsSql = (
  schema: string,
  table: TableSchema,
  rowCount: number,
  mode: "insert" | "upsert",
) => {
  const width = table.columns.length;
  const names = table.columns.map(({ name }) => quote(name));
  const tuples = Array.from({ length: rowCount }, (_, row) => {
    const placeholders = names.map((_name, column) => `$${row * width + column + 1}`);

    return `(${placeholders.join(", ")})`;
  });
  const insert = `INSERT INTO ${qualified(schema, table.name)} (${names.join(", ")}) VALUES ${tuples.join(", ")}`;

  if (mode === "insert") {
    return insert;
  }

  const updates = table.columns
    .filter((column) => !column.primaryKey)
    .map(({ name }) => `${quote(name)} = EXCLUDED.${quote(name)}`);
  const action = updates.length > 0 ? `DO UPDATE SET ${updates.join(", ")}` : "DO NOTHING";

  return `${insert} ON CONFLICT (${keyColumns(table).join(", ")}) ${action}`;
};

export const batches = (table: TableSchema, rows: ReadonlyArray<Row>) => {
  const size = Math.max(1, Math.floor(MAX_PARAMETERS / table.columns.length));

  return Array.from({ length: Math.ceil(rows.length / size) }, (_, index) =>
    rows.slice(index * size, (index + 1) * size),
  );
};

const DIGITS_PAST_MICROSECONDS = /(?<=\.\d{6})\d+/;

const postgresValue = (type: ColumnType, value: Row[string] | undefined) =>
  type === "timestamp" && typeof value === "string"
    ? value.replace(DIGITS_PAST_MICROSECONDS, "")
    : (value ?? null);

export const rowValues = (table: TableSchema, rows: ReadonlyArray<Row>) =>
  rows.flatMap((row) => table.columns.map(({ name, type }) => postgresValue(type, row[name])));
