import type { SqlDialect } from "./dialect.ts";
import { plain } from "./statement.ts";
import type { SqlStatement } from "./statement.ts";

const STATE_TABLE = "_datatap_state";

export const createStateTable = (dialect: SqlDialect) =>
  plain(
    `CREATE TABLE IF NOT EXISTS ${dialect.table(STATE_TABLE)} (table_name ${dialect.keyTypes.text} PRIMARY KEY, state ${dialect.stateTypes.state} NOT NULL, updated_at ${dialect.stateTypes.updatedAt} NOT NULL)`,
  );

export const readState = (dialect: SqlDialect, table: string): SqlStatement => ({
  sql: `SELECT ${dialect.stateText("state")} AS state FROM ${dialect.table(STATE_TABLE)} WHERE table_name = ${dialect.placeholder(1)}`,
  values: [table],
});

export const writeState = (
  dialect: SqlDialect,
  table: string,
  state: string,
  updatedAt: string,
): SqlStatement => ({
  sql: `INSERT INTO ${dialect.table(STATE_TABLE)} (table_name, state, updated_at) VALUES (${dialect.placeholder(1)}, ${dialect.placeholder(2)}, ${dialect.placeholder(3)})${dialect.onConflict(["table_name"], ["state", "updated_at"])}`,
  values: [table, state, updatedAt],
});
