import type { Destination, DestinationTransaction, Row, TableSchema } from "@datatap/core";
import { DatabaseSync } from "node:sqlite";

import { addColumnSql, createTableSql, quote, toSqlValues, writeRowsSql } from "./sql.ts";

export type SqliteOptions = { readonly path: string } | { readonly database: DatabaseSync };

const STATE_TABLE = quote("_datatap_state");

const CREATE_STATE_TABLE = `CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (pipeline_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)`;

const READ_STATE = `SELECT state FROM ${STATE_TABLE} WHERE pipeline_name = ?`;

const WRITE_STATE = `INSERT INTO ${STATE_TABLE} (pipeline_name, state, updated_at) VALUES (?, ?, ?) ON CONFLICT (pipeline_name) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`;

const prepareWrite = (database: DatabaseSync, sql: string) => {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);

  return statement;
};

const writeRows = (
  database: DatabaseSync,
  table: TableSchema,
  rows: ReadonlyArray<Row>,
  mode: "insert" | "upsert",
) => {
  const statement = prepareWrite(database, writeRowsSql(table, mode));

  for (const row of rows) {
    statement.run(...toSqlValues(table, row));
  }
};

const readState = (database: DatabaseSync, pipeline: string) => {
  const state = database.prepare(READ_STATE).get(pipeline)?.["state"];

  return typeof state === "string" ? state : undefined;
};

const transaction = (database: DatabaseSync): DestinationTransaction => ({
  lockResource: async () => {},
  lockState: async () => {},
  readState: async (pipeline) => readState(database, pipeline),
  applySchemaChanges: async (changes) => {
    for (const change of changes) {
      if (change.kind === "create-table") {
        database.exec(createTableSql(change.table));
      } else {
        for (const column of change.columns) {
          database.exec(addColumnSql(change.table, column));
        }
      }
    }
  },
  truncate: async (table) => {
    database.exec(`DELETE FROM ${quote(table.name)}`);
  },
  insert: async (table, rows) => {
    writeRows(database, table, rows, "insert");
  },
  upsert: async (table, rows) => {
    writeRows(database, table, rows, "upsert");
  },
  writeState: async (pipeline, state) => {
    prepareWrite(database, WRITE_STATE).run(pipeline, state, new Date().toISOString());
  },
  commit: async () => {
    database.exec("COMMIT");
  },
  rollback: async () => {
    database.exec("ROLLBACK");
  },
});

export const sqlite = (options: SqliteOptions): Destination => ({
  name: "sqlite",
  connect: async () => {
    const owned = "path" in options;
    const database = "path" in options ? new DatabaseSync(options.path) : options.database;

    database.exec(CREATE_STATE_TABLE);

    return {
      readState: async (pipeline) => readState(database, pipeline),
      begin: async () => {
        database.exec("BEGIN IMMEDIATE");

        return transaction(database);
      },
      close: async () => {
        if (owned) {
          database.close();
        }
      },
    };
  },
});
