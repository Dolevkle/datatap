import { attemptPromise } from "@datatap/core/internal";
import { createStateTable, SqlDriver } from "@datatap/sql";
import type { OpenTransaction, SqlStatement } from "@datatap/sql";
import { DuckDBInstance } from "@duckdb/node-api";
import { Effect, Exit, Layer, Schema, Scope } from "effect";

import { duckdbDialect } from "./dialect.ts";
import { locksOf } from "./locks.ts";

export type DuckdbSource = { readonly path: string } | { readonly instance: DuckDBInstance };

const DatabaseFile = Schema.Tuple([Schema.Struct({ path: Schema.NullOr(Schema.String) })]);

const decodeDatabaseFile = Schema.decodeUnknownSync(DatabaseFile);

export const duckdbDriver = (source: DuckdbSource) =>
  Layer.effect(
    SqlDriver,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const instance =
        "instance" in source
          ? source.instance
          : yield* Effect.acquireRelease(
              attemptPromise(() => DuckDBInstance.fromCache(source.path)),
              (cached) => Effect.sync(() => cached.closeSync()),
            );
      const connection = yield* Effect.acquireRelease(
        attemptPromise(() => instance.connect()),
        (opened) => Effect.sync(() => opened.closeSync()),
      );

      const execute = (statement: SqlStatement) =>
        attemptPromise(() => connection.run(statement.sql, [...statement.values])).pipe(
          Effect.asVoid,
        );
      const query = (statement: SqlStatement) =>
        attemptPromise(async () => {
          const result = await connection.runAndReadAll(statement.sql, [...statement.values]);

          return result.getRowObjectsJson();
        });

      const file = yield* attemptPromise(async () => {
        const result = await connection.runAndReadAll(
          "SELECT path FROM duckdb_databases() WHERE database_name = current_database()",
        );
        const [database] = decodeDatabaseFile(result.getRowObjectsJson());

        return database.path;
      });
      const locks = yield* locksOf(instance, file);

      yield* locks.setup.withPermit(execute(createStateTable(duckdbDialect)));

      const open = (table: string) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const held = yield* Scope.fork(scope);
            const end = Scope.close(held, Exit.void);
            let endedByCommit = false;
            const transaction: OpenTransaction = {
              commit: Effect.ensuring(
                Effect.suspend(() => {
                  endedByCommit = true;

                  return execute({ sql: "COMMIT", values: [] });
                }),
                end,
              ),
              rollback: Effect.ensuring(
                Effect.suspend(() =>
                  endedByCommit ? Effect.void : execute({ sql: "ROLLBACK", values: [] }),
                ),
                end,
              ),
            };

            yield* restore(Scope.provide(held)(locks.table(table).takeScoped(1))).pipe(
              Effect.andThen(execute({ sql: "BEGIN TRANSACTION", values: [] })),
              Effect.onError(() => end),
            );

            return transaction;
          }),
        );

      return SqlDriver.of({ dialect: duckdbDialect, execute, query, open });
    }),
  );
