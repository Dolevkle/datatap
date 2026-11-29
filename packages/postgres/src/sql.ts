import type {
  ColumnSchema,
  ColumnType,
  DatabaseSchema,
  DriverType,
  Row,
  TableSchema,
} from "@datatap/core";

import { identifier, quote } from "./identifiers.ts";

const POSTGRES_TYPES = {
  text: { sqlType: "text", driverType: "string" },
  bigint: { sqlType: "bigint", driverType: "string" },
  double: { sqlType: "double precision", driverType: "number" },
  bool: { sqlType: "boolean", driverType: "boolean" },
  timestamp: { sqlType: "timestamptz", driverType: "Date" },
  json: { sqlType: "jsonb", driverType: "unknown" },
} as const satisfies Record<
  ColumnType,
  { readonly sqlType: string; readonly driverType: DriverType }
>;

const MAX_PARAMETERS = 65_535;

const qualified = (schema: string, table: string) => `${quote(schema)}.${quote(table)}`;

const definition = (column: ColumnSchema) =>
  `${quote(column.name)} ${POSTGRES_TYPES[column.type].sqlType}`;

const keyColumns = (table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey).map(({ name }) => quote(name));

const hasPrimaryKey = (table: TableSchema) =>
  table.writeDisposition === "merge" && table.columns.some((column) => column.primaryKey);

export const createTableSql = (schema: string, table: TableSchema) => {
  const keys = keyColumns(table);
  const constraint = hasPrimaryKey(table) ? [`PRIMARY KEY (${keys.join(", ")})`] : [];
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

export const rowValues = (table: TableSchema, rows: ReadonlyArray<Row>) =>
  rows.flatMap((row) => table.columns.map(({ name }) => row[name] ?? null));

export const describeTables = (
  schema: string,
  tables: ReadonlyArray<TableSchema>,
): DatabaseSchema => ({
  dialect: "postgres",
  namespace: identifier(schema),
  tables: tables.map((table) => ({
    name: identifier(table.name),
    columns: table.columns.map((column) => ({
      name: identifier(column.name),
      type: column.type,
      ...POSTGRES_TYPES[column.type],
      primaryKey: hasPrimaryKey(table) && column.primaryKey,
    })),
  })),
});
