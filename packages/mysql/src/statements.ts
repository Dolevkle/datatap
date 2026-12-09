import type { TableSchema } from "@datatap/core";
import { conflictClause, createTable, plain } from "@datatap/sql";
import type { SqlDialect, SqlStatement } from "@datatap/sql";

const STAGE = "_datatap_stage";

export const stageOf = (table: TableSchema): TableSchema => ({ ...table, name: STAGE });

const STAGE_ROW = "_datatap_stage_row";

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

export const acquireLock = (parts: ReadonlyArray<string>): SqlStatement => ({
  sql: `SELECT GET_LOCK(SHA2(CONCAT_WS('/', ${parts.map(() => "?").join(", ")}), 256), -1) AS granted`,
  values: parts,
});

export const releaseLock = (parts: ReadonlyArray<string>): SqlStatement => ({
  sql: `SELECT RELEASE_LOCK(SHA2(CONCAT_WS('/', ${parts.map(() => "?").join(", ")}), 256)) AS released`,
  values: parts,
});

export const moveRows = (dialect: SqlDialect, table: TableSchema): SqlStatement => {
  const names = table.columns.map(({ name }) => dialect.identifier(name));
  const conflict = table.writeDisposition === "merge" ? conflictClause(dialect, table) : "";

  return plain(
    `INSERT INTO ${dialect.table(table.name)} (${names.join(", ")}) SELECT ${names.join(", ")} FROM ${dialect.table(STAGE)}${conflict}`,
  );
};
