import type { Row, TableSchema } from "@datatap/core";
import { DELETED_COLUMN as DELETED, STAGE_ROW_COLUMN as STAGE_ROW } from "@datatap/core/internal";
import { createTable, plain } from "@datatap/sql";
import type { SqlDialect, SqlStatement } from "@datatap/sql";

import { duplicateUpdate } from "./dialect.ts";

const STAGE = "_datatap_stage";

const merges = (table: TableSchema) => table.writeDisposition === "merge";

export const stageOf = (table: TableSchema): TableSchema => ({
  ...table,
  name: STAGE,
  columns: merges(table)
    ? [...table.columns, { name: DELETED, type: "bool", primaryKey: false }]
    : table.columns,
});

export const stagedRow = (table: TableSchema, row: Row, deleted: boolean): Row =>
  merges(table) ? { ...row, [DELETED]: deleted } : row;

export const createStage = (dialect: SqlDialect, table: TableSchema): SqlStatement =>
  createTable(dialect, stageOf(table), {
    temporary: true,
    extra:
      table.writeDisposition === "merge"
        ? []
        : [`${dialect.identifier(STAGE_ROW)} BIGINT AUTO_INCREMENT PRIMARY KEY`],
  });

export const dropStage = (dialect: SqlDialect): SqlStatement =>
  plain(`DROP TEMPORARY TABLE IF EXISTS ${dialect.table(STAGE)}`);

const namesOf = (dialect: SqlDialect, table: TableSchema, keys: boolean) =>
  table.columns
    .filter((column) => column.primaryKey === keys)
    .map(({ name }) => dialect.identifier(name));

export const deleteStaged = (dialect: SqlDialect, table: TableSchema): SqlStatement => {
  const matches = namesOf(dialect, table, true).map((key) => `target.${key} = stage.${key}`);

  return plain(
    `DELETE target FROM ${dialect.table(table.name)} AS target INNER JOIN ${dialect.table(STAGE)} AS stage ON ${matches.join(" AND ")} WHERE stage.${dialect.identifier(DELETED)} = 1`,
  );
};

export const moveRows = (dialect: SqlDialect, table: TableSchema): SqlStatement => {
  const names = table.columns.map(({ name }) => dialect.identifier(name));
  const source = `SELECT ${names.join(", ")} FROM ${dialect.table(STAGE)}`;
  const target = `INSERT INTO ${dialect.table(table.name)} (${names.join(", ")}) ${source}`;

  return plain(
    merges(table)
      ? `${target} AS new WHERE new.${dialect.identifier(DELETED)} = 0 ${duplicateUpdate(namesOf(dialect, table, true), namesOf(dialect, table, false))}`
      : target,
  );
};
