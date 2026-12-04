import { DriverError, attemptPromise } from "@datatap/core/internal";
import { SqlDriver, createStateTable } from "@datatap/sql";
import type { OpenTransaction, SqlValue } from "@datatap/sql";
import { Effect, Exit, Layer } from "effect";
import { Pool } from "pg";
import type { PoolClient, QueryResultRow } from "pg";

import { postgresDialect } from "./dialect.ts";
import { quote } from "./identifiers.ts";

export type PostgresSource = { readonly connectionString: string } | { readonly pool: Pool };

const CLOSED_CONNECTION_CHECK_INTERVAL = "1s";

const FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS = 140_000;

const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

export const postgresDriver = (source: PostgresSource, schema: string) =>
  Layer.effect(
    SqlDriver,
    Effect.gen(function* () {
      const dialect = postgresDialect(schema);
      const pool =
        "pool" in source
          ? source.pool
          : yield* Effect.acquireRelease(
              Effect.sync(() => new Pool({ connectionString: source.connectionString, max: 1 })),
              (owned) => Effect.promise(() => owned.end()),
            );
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
      const run = <R extends QueryResultRow = QueryResultRow>(
        sql: string,
        values: ReadonlyArray<SqlValue> = [],
      ) =>
        attemptPromise(() => client.query<R>(sql, [...values])).pipe(
          Effect.mapError((error) =>
            connectionError === undefined ? error : new DriverError({ cause: connectionError }),
          ),
        );

      const version = yield* run<{ readonly version: number }>(
        "SELECT current_setting('server_version_num')::int AS version",
      );
      const checksClosedConnections =
        (version.rows[0]?.version ?? 0) >= FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS;

      yield* run("BEGIN");
      yield* run(LOCK, [JSON.stringify(["datatap-setup", schema])]);
      yield* run(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`);
      yield* run(createStateTable(dialect).sql);
      yield* run("COMMIT");

      const transaction: OpenTransaction = {
        commit: Effect.asVoid(run("COMMIT")),
        rollback: Effect.suspend(() =>
          released === "destroyed" ? Effect.void : Effect.asVoid(run("ROLLBACK")),
        ),
      };

      const open = Effect.fnUntraced(
        function* (table: string) {
          yield* run("BEGIN");

          if (checksClosedConnections) {
            yield* run(
              `SET LOCAL client_connection_check_interval = '${CLOSED_CONNECTION_CHECK_INTERVAL}'`,
            );
          }

          yield* run(LOCK, [JSON.stringify(["datatap-table", schema, table])]);

          return transaction;
        },
        Effect.onInterrupt(() => Effect.sync(() => release(client, true))),
        Effect.onError(() =>
          released === "destroyed"
            ? Effect.void
            : run("ROLLBACK").pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "Rolling back the transaction that failed to open failed",
                }),
              ),
        ),
      );

      return SqlDriver.of({
        dialect,
        execute: (statement) => Effect.asVoid(run(statement.sql, statement.values)),
        query: (statement) =>
          Effect.map(run(statement.sql, statement.values), (result) => result.rows),
        open,
      });
    }),
  );
