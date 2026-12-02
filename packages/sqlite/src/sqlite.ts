import type { Destination, Row, TableSchema } from "@datatap/core";
import { attempt, fromEffect } from "@datatap/core/internal";
import type { EffectTransaction } from "@datatap/core/internal";
import { DateTime, Effect } from "effect";
import { DatabaseSync } from "node:sqlite";

import { retryWhileBusy } from "./busy.ts";
import { classifySqliteError } from "./failures.ts";
import { addColumnSql, createTableSql, quote, toSqlValues, writeRowsSql } from "./sql.ts";

export type SqliteOptions = ({ readonly path: string } | { readonly database: DatabaseSync }) & {
  readonly busyTimeoutMs?: number | undefined;
};

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

type TransactionState = "idle" | "open" | "closed";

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

export const session = (database: DatabaseSync, busyTimeoutMs: number) => {
  const exec = (sql: string) => attempt(() => database.exec(sql));
  const retryBusy = retryWhileBusy(busyTimeoutMs);

  const readState = (pipeline: string) =>
    attempt(() => {
      if (database.prepare(STATE_TABLE_EXISTS).get() === undefined) {
        return undefined;
      }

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

  const transaction = (): EffectTransaction => {
    let state: TransactionState = "idle";

    const opened = Effect.suspend(() =>
      state === "idle"
        ? retryBusy(
            attempt(() => {
              database.exec("BEGIN IMMEDIATE");
              state = "open";
            }),
          ).pipe(Effect.andThen(exec(CREATE_STATE_TABLE)))
        : Effect.void,
    );

    const inTransaction = <A, E>(operation: Effect.Effect<A, E>) =>
      Effect.andThen(opened, operation);

    return {
      lockResource: () => opened,
      lockState: () => opened,
      readState: (pipeline) => inTransaction(readState(pipeline)),
      applySchemaChanges: (changes) =>
        inTransaction(
          Effect.forEach(
            changes.flatMap((change) =>
              change.kind === "create-table"
                ? [createTableSql(change.table)]
                : change.columns.map((column) => addColumnSql(change.table, column)),
            ),
            exec,
            { discard: true },
          ),
        ),
      truncate: (table) => inTransaction(exec(`DELETE FROM ${quote(table.name)}`)),
      insert: (table, rows) => inTransaction(writeRows(table, rows, "insert")),
      upsert: (table, rows) => inTransaction(writeRows(table, rows, "upsert")),
      writeState: (pipeline, written) =>
        inTransaction(
          Effect.flatMap(DateTime.now, (now) =>
            attempt(() => {
              prepareWrite(database, WRITE_STATE).run(pipeline, written, DateTime.formatIso(now));
            }),
          ),
        ),
      commit: Effect.suspend(() =>
        state === "open"
          ? Effect.interruptible(
              retryBusy(
                attempt(() => {
                  database.exec("COMMIT");
                  state = "closed";
                }),
              ),
            )
          : Effect.void,
      ),
      rollback: Effect.suspend(() =>
        state === "open"
          ? attempt(() => {
              database.exec("ROLLBACK");
              state = "closed";
            })
          : Effect.void,
      ),
    };
  };

  return {
    readState: (pipeline: string) => retryBusy(readState(pipeline)),
    begin: Effect.sync(transaction),
  };
};

export const sqlite = (options: SqliteOptions): Destination => {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;

  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new TypeError(`busyTimeoutMs must be a non-negative integer, got ${busyTimeoutMs}.`);
  }

  return fromEffect(
    "sqlite",
    Effect.gen(function* () {
      const database =
        "path" in options
          ? yield* Effect.acquireRelease(
              attempt(() => new DatabaseSync(options.path)),
              (owned) => Effect.sync(() => owned.close()),
            )
          : options.database;

      return session(database, busyTimeoutMs);
    }),
    classifySqliteError,
  );
};
