import type { Destination, Row, TableSchema } from "@datatap/core";
import { DriverError, attemptPromise, fromEffect } from "@datatap/core/internal";
import type { EffectTransaction } from "@datatap/core/internal";
import { Effect, Exit } from "effect";
import { Pool } from "pg";
import type { PoolClient, QueryResultRow } from "pg";

import { classifyPostgresError } from "./failures.ts";
import { quote } from "./identifiers.ts";
import { addColumnsSql, batches, createTableSql, rowValues, writeRowsSql } from "./sql.ts";

export type PostgresOptions =
  | { readonly connectionString: string; readonly schema?: string | undefined }
  | { readonly pool: Pool; readonly schema?: string | undefined };

const CLOSED_CONNECTION_CHECK_INTERVAL = "1s";

const FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS = 140_000;

const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

const session = Effect.fnUntraced(function* (pool: Pool, schema: string) {
  let released: "no" | "returned" | "destroyed" = "no";
  let connectionError: Error | undefined;
  const recordConnectionError = (error: Error) => {
    connectionError ??= error;
  };
  const release = (connected: PoolClient, destroy: boolean) => {
    if (released === "no") {
      released = destroy ? "destroyed" : "returned";
      connected.off("error", recordConnectionError);
      connected.release(destroy);
    }
  };
  const client = yield* Effect.acquireRelease(
    attemptPromise(() => pool.connect()).pipe(
      Effect.tap((connected) =>
        Effect.sync(() => {
          connected.on("error", recordConnectionError);
        }),
      ),
    ),
    (connected, exit) => Effect.sync(() => release(connected, Exit.isFailure(exit))),
  );
  const query = <R extends QueryResultRow = QueryResultRow>(sql: string, values?: Array<unknown>) =>
    attemptPromise(() => client.query<R>(sql, values)).pipe(
      Effect.mapError((error) =>
        connectionError === undefined ? error : new DriverError({ cause: connectionError }),
      ),
    );
  const stateTable = `${quote(schema)}.${quote("_datatap_state")}`;

  const version = yield* query<{ readonly version: number }>(
    "SELECT current_setting('server_version_num')::int AS version",
  );
  const checksClosedConnections =
    (version.rows[0]?.version ?? 0) >= FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS;

  yield* query("BEGIN");
  yield* query(LOCK, [JSON.stringify(["datatap-setup", schema])]);
  yield* query(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`);
  yield* query(
    `CREATE TABLE IF NOT EXISTS ${stateTable} (pipeline_name text PRIMARY KEY, state jsonb NOT NULL, updated_at timestamptz NOT NULL)`,
  );
  yield* query("COMMIT");

  const lockUntilCommit = (key: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (checksClosedConnections) {
        yield* query(
          `SET LOCAL client_connection_check_interval = '${CLOSED_CONNECTION_CHECK_INTERVAL}'`,
        );
      }

      yield* query(LOCK, [JSON.stringify(key)]);
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => release(client, true))));

  const readState = (pipeline: string) =>
    query<{ readonly state: string }>(
      `SELECT state::text AS state FROM ${stateTable} WHERE pipeline_name = $1`,
      [pipeline],
    ).pipe(Effect.map((result) => result.rows[0]?.state));

  const writeRows = (table: TableSchema, rows: ReadonlyArray<Row>, mode: "insert" | "upsert") =>
    Effect.forEach(
      batches(table, rows),
      (batch) => query(writeRowsSql(schema, table, batch.length, mode), rowValues(table, batch)),
      { discard: true },
    );

  const transaction: EffectTransaction = {
    lockResource: ({ pipeline, resource }) =>
      lockUntilCommit(["datatap-resource", schema, pipeline, resource]),
    lockState: (pipeline) => lockUntilCommit(["datatap-state", schema, pipeline]),
    readState,
    applySchemaChanges: (changes) =>
      Effect.forEach(
        changes,
        (change) =>
          query(
            change.kind === "create-table"
              ? createTableSql(schema, change.table)
              : addColumnsSql(schema, change.table, change.columns),
          ),
        { discard: true },
      ),
    truncate: (table) =>
      query(`DELETE FROM ${quote(schema)}.${quote(table.name)}`).pipe(Effect.asVoid),
    insert: (table, rows) => writeRows(table, rows, "insert"),
    upsert: (table, rows) => writeRows(table, rows, "upsert"),
    writeState: (pipeline, state) =>
      query(
        `INSERT INTO ${stateTable} (pipeline_name, state, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (pipeline_name) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
        [pipeline, state],
      ).pipe(Effect.asVoid),
    commit: query("COMMIT").pipe(Effect.asVoid),
    rollback: Effect.suspend(() =>
      released === "destroyed" ? Effect.void : query("ROLLBACK").pipe(Effect.asVoid),
    ),
  };

  return { readState, begin: query("BEGIN").pipe(Effect.as(transaction)) };
});

export const postgres = (options: PostgresOptions): Destination =>
  fromEffect(
    "postgres",
    Effect.gen(function* () {
      const pool =
        "pool" in options
          ? options.pool
          : yield* Effect.acquireRelease(
              Effect.sync(() => new Pool({ connectionString: options.connectionString, max: 1 })),
              (owned) => Effect.promise(() => owned.end()),
            );

      return yield* session(pool, options.schema ?? "public");
    }),
    classifyPostgresError,
  );
