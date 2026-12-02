import type { Destination, Row, TableSchema } from "@datatap/core";
import { attempt, fromEffect } from "@datatap/core/internal";
import type { EffectTransaction } from "@datatap/core/internal";
import { DateTime, Effect } from "effect";
import { DatabaseSync } from "node:sqlite";

import { classifySqliteError } from "./failures.ts";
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

const session = (database: DatabaseSync) => {
  const exec = (sql: string) => attempt(() => database.exec(sql));

  const readState = (pipeline: string) =>
    attempt(() => {
      const state = database.prepare(READ_STATE).get(pipeline)?.["state"];

      return typeof state === "string" ? state : undefined;
    });

  const writeRows = (table: TableSchema, rows: ReadonlyArray<Row>, mode: "insert" | "upsert") =>
    attempt(() => {
      const statement = prepareWrite(database, writeRowsSql(table, mode));

      for (const row of rows) {
        statement.run(...toSqlValues(table, row));
      }
    });

  const transaction: EffectTransaction = {
    lockResource: () => Effect.void,
    lockState: () => Effect.void,
    readState,
    applySchemaChanges: (changes) =>
      Effect.forEach(
        changes.flatMap((change) =>
          change.kind === "create-table"
            ? [createTableSql(change.table)]
            : change.columns.map((column) => addColumnSql(change.table, column)),
        ),
        exec,
        { discard: true },
      ),
    truncate: (table) => exec(`DELETE FROM ${quote(table.name)}`),
    insert: (table, rows) => writeRows(table, rows, "insert"),
    upsert: (table, rows) => writeRows(table, rows, "upsert"),
    writeState: (pipeline, state) =>
      Effect.flatMap(DateTime.now, (now) =>
        attempt(() => {
          prepareWrite(database, WRITE_STATE).run(pipeline, state, DateTime.formatIso(now));
        }),
      ),
    commit: exec("COMMIT"),
    rollback: exec("ROLLBACK"),
  };

  return { readState, begin: exec("BEGIN IMMEDIATE").pipe(Effect.as(transaction)) };
};

export const sqlite = (options: SqliteOptions): Destination =>
  fromEffect(
    "sqlite",
    Effect.gen(function* () {
      const database =
        "path" in options
          ? yield* Effect.acquireRelease(
              attempt(() => new DatabaseSync(options.path)),
              (owned) => Effect.sync(() => owned.close()),
            )
          : options.database;

      yield* attempt(() => database.exec(CREATE_STATE_TABLE));

      return session(database);
    }),
    classifySqliteError,
  );
