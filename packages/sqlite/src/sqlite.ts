import type { Destination, DestinationTransaction, Row, TableSchema } from "@datatap/core";
import { DatabaseSync } from "node:sqlite";

import {
  addColumnSql,
  createTableSql,
  describeTables,
  quote,
  toSqlValues,
  writeRowsSql,
} from "./sql.ts";

export type SqliteOptions = { readonly path: string } | { readonly database: DatabaseSync };

const STATE_TABLE = quote("_datatap_state");

const CREATE_STATE_TABLE = `CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (pipeline_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)`;

const STATE_TABLE_EXISTS =
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_datatap_state'";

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

const transaction = (database: DatabaseSync): DestinationTransaction => ({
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
  describe: describeTables,
  connect: async () => {
    const owned = "path" in options;
    const database = "path" in options ? new DatabaseSync(options.path) : options.database;

    return {
      readState: async (pipeline) => {
        if (database.prepare(STATE_TABLE_EXISTS).get() === undefined) {
          return undefined;
        }

        const state = database.prepare(READ_STATE).get(pipeline)?.["state"];

        return typeof state === "string" ? state : undefined;
      },
      begin: async () => {
        database.exec(CREATE_STATE_TABLE);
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
