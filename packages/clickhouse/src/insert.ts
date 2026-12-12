import type { ColumnSchema, TableSchema } from "@datatap/core";

import { quoteIdentifier, quoteString } from "./quoting.ts";
import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";

interface Stamp {
  readonly version: number;
  readonly deleted: 0 | 1;
}

const insertFrom = (stage: string, columns: ReadonlyArray<ColumnSchema>, stamp?: Stamp) => {
  const structure = columns
    .map((column) => `${quoteIdentifier(column.name)} Nullable(String)`)
    .join(", ");
  const names = columns.map((column) => quoteIdentifier(column.name));
  const selected = columns.map((column) =>
    column.type === "double"
      ? `toFloat64(${quoteIdentifier(column.name)}) AS ${quoteIdentifier(column.name)}`
      : quoteIdentifier(column.name),
  );
  const stamped =
    stamp === undefined
      ? { names: [], values: [] }
      : {
          names: [quoteIdentifier(VERSION_COLUMN), quoteIdentifier(DELETED_COLUMN)],
          values: [String(stamp.version), String(stamp.deleted)],
        };

  return `INSERT INTO ${quoteIdentifier(stage)} (${[...names, ...stamped.names].join(", ")}) SELECT ${[...selected, ...stamped.values].join(", ")} FROM input(${quoteString(structure)}) FORMAT JSONEachRow`;
};

export const keyColumns = (table: TableSchema) =>
  table.columns.filter(({ primaryKey }) => primaryKey);

export const insertRows = (stage: string, table: TableSchema, version?: number) =>
  insertFrom(stage, table.columns, version === undefined ? undefined : { version, deleted: 0 });

export const insertTombstones = (stage: string, table: TableSchema, version: number) =>
  insertFrom(stage, keyColumns(table), { version, deleted: 1 });
