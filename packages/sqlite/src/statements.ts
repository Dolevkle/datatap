import type { SqlStatement } from "@datatap/sql";
import type { DatabaseSync } from "node:sqlite";

export const bindable = (statement: SqlStatement) =>
  statement.values.map((value) => (typeof value === "boolean" ? Number(value) : value));

export const prepared = (database: DatabaseSync, statement: SqlStatement) => {
  const result = database.prepare(statement.sql);

  result.setReadBigInts(true);

  return result;
};
