import type { ColumnSchema, ColumnType, TableSchema } from "@datatap/core";

import { quoteIdentifier, quoteString } from "./quoting.ts";

const TYPES: Readonly<Record<ColumnType, string>> = {
  text: "String",
  bigint: "Int64",
  double: "Float64",
  bool: "Bool",
  timestamp: "String",
  json: "String",
};

const nullable = ({ type }: ColumnSchema) => `Nullable(${TYPES[type]})`;

const definitionType = (column: ColumnSchema, merges: boolean) =>
  merges && column.primaryKey ? TYPES[column.type] : nullable(column);

const definition = (column: ColumnSchema, merges: boolean) =>
  `${quoteIdentifier(column.name)} ${definitionType(column, merges)}`;

export const createTable = (name: string, table: TableSchema) => {
  const merges = table.writeDisposition === "merge";
  const columns = table.columns.map((column) => definition(column, merges)).join(", ");
  const keys = table.columns
    .filter((column) => column.primaryKey)
    .map((column) => quoteIdentifier(column.name))
    .join(", ");

  return merges
    ? `CREATE TABLE ${quoteIdentifier(name)} (${columns}) ENGINE = ReplacingMergeTree ORDER BY (${keys})`
    : `CREATE TABLE ${quoteIdentifier(name)} (${columns}) ENGINE = MergeTree ORDER BY tuple()`;
};

export const createLike = (name: string, source: string) =>
  `CREATE TABLE ${quoteIdentifier(name)} AS ${quoteIdentifier(source)}`;

export const createLikeIfAbsent = (name: string, source: string) =>
  `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(name)} AS ${quoteIdentifier(source)}`;

export const addColumn = (name: string, column: ColumnSchema) =>
  `ALTER TABLE ${quoteIdentifier(name)} ADD COLUMN ${quoteIdentifier(column.name)} ${nullable(column)}`;

export const addColumnIfAbsent = (name: string, column: string, type: string) =>
  `ALTER TABLE ${quoteIdentifier(name)} ADD COLUMN IF NOT EXISTS ${quoteIdentifier(column)} ${type}`;

export const insertRows = (stage: string, table: TableSchema) => {
  const structure = table.columns
    .map((column) => `${quoteIdentifier(column.name)} Nullable(String)`)
    .join(", ");
  const selected = table.columns.map((column) =>
    column.type === "double"
      ? `toFloat64(${quoteIdentifier(column.name)}) AS ${quoteIdentifier(column.name)}`
      : quoteIdentifier(column.name),
  );

  return `INSERT INTO ${quoteIdentifier(stage)} SELECT ${selected.join(", ")} FROM input(${quoteString(structure)}) FORMAT JSONEachRow`;
};
