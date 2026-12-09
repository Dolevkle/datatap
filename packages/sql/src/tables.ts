import type { ColumnSchema, Row, SchemaChange, TableSchema } from "@datatap/core";

import type { SqlDialect } from "./dialect.ts";
import { plain } from "./statement.ts";
import type { SqlStatement } from "./statement.ts";

const definition = (
  dialect: SqlDialect,
  column: ColumnSchema,
  types: SqlDialect["types"] = dialect.types,
) => `${dialect.identifier(column.name)} ${types[column.type]}`;

const keyColumns = (dialect: SqlDialect, table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey).map(({ name }) => dialect.identifier(name));

export const createTable = (
  dialect: SqlDialect,
  table: TableSchema,
  {
    temporary = false,
    extra = [],
  }: { readonly temporary?: boolean; readonly extra?: ReadonlyArray<string> } = {},
) => {
  const merges = table.writeDisposition === "merge";
  const columns = table.columns.map((column) =>
    merges && column.primaryKey
      ? `${definition(dialect, column, dialect.keyTypes)} NOT NULL`
      : definition(dialect, column),
  );
  const parts = [
    ...columns,
    ...(merges ? [`PRIMARY KEY (${keyColumns(dialect, table).join(", ")})`] : []),
    ...extra,
  ];

  return plain(
    `CREATE ${temporary ? "TEMPORARY " : ""}TABLE ${dialect.table(table.name)} (${parts.join(", ")})`,
  );
};

export const addColumn = (dialect: SqlDialect, table: TableSchema, column: ColumnSchema) =>
  plain(`ALTER TABLE ${dialect.table(table.name)} ADD COLUMN ${definition(dialect, column)}`);

export const schemaChange = (
  dialect: SqlDialect,
  change: SchemaChange,
): ReadonlyArray<SqlStatement> =>
  change.kind === "create-table"
    ? [createTable(dialect, change.table)]
    : change.columns.map((column) => addColumn(dialect, change.table, column));

export const truncate = (dialect: SqlDialect, table: TableSchema) =>
  plain(`DELETE FROM ${dialect.table(table.name)}`);

export const conflictClause = (dialect: SqlDialect, table: TableSchema) =>
  dialect.onConflict(
    keyColumns(dialect, table),
    table.columns
      .filter((column) => !column.primaryKey)
      .map(({ name }) => dialect.identifier(name)),
  );

export const writeRows = (
  dialect: SqlDialect,
  table: TableSchema,
  rows: ReadonlyArray<Row>,
  mode: "insert" | "upsert",
): ReadonlyArray<SqlStatement> => {
  const width = table.columns.length;
  const size = Math.max(1, Math.floor(dialect.maxParameters / width));
  const names = table.columns.map(({ name }) => dialect.identifier(name));
  const conflict = mode === "upsert" ? conflictClause(dialect, table) : "";

  return Array.from({ length: Math.ceil(rows.length / size) }, (_, index) => {
    const batch = rows.slice(index * size, (index + 1) * size);
    const tuples = batch.map((_row, rowIndex) => {
      const placeholders = names.map((_name, column) =>
        dialect.placeholder(rowIndex * width + column + 1),
      );

      return `(${placeholders.join(", ")})`;
    });

    return {
      sql: `INSERT INTO ${dialect.table(table.name)} (${names.join(", ")}) VALUES ${tuples.join(", ")}${conflict}`,
      values: batch.flatMap((row) =>
        table.columns.map(({ name, type }) => dialect.value(type, row[name])),
      ),
    };
  });
};
