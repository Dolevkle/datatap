import { attempt } from "@datatap/core/internal";
import { createStateTable, SqlDriver } from "@datatap/sql";
import type { OpenTransaction, SqlStatement } from "@datatap/sql";
import { Effect, Layer } from "effect";
import { DatabaseSync } from "node:sqlite";

import { retryWhileBusy } from "./busy.ts";
import { sqliteDialect } from "./dialect.ts";

export type SqliteSource = { readonly path: string } | { readonly database: DatabaseSync };

const bindable = (statement: SqlStatement) =>
  statement.values.map((value) => (typeof value === "boolean" ? Number(value) : value));

export const sqliteDriver = (source: SqliteSource, busyTimeoutMs: number) =>
  Layer.effect(
    SqlDriver,
    Effect.gen(function* () {
      const database =
        "path" in source
          ? yield* Effect.acquireRelease(
              attempt(() => new DatabaseSync(source.path)),
              (owned) => Effect.sync(() => owned.close()),
            )
          : source.database;
      const retryBusy = retryWhileBusy(busyTimeoutMs);

      const prepare = (statement: SqlStatement) => {
        const prepared = database.prepare(statement.sql);

        prepared.setReadBigInts(true);

        return prepared;
      };
      const exec = (sql: string) =>
        attempt(() => {
          database.exec(sql);
        });
      const execute = (statement: SqlStatement) =>
        attempt(() => {
          prepare(statement).run(...bindable(statement));
        });

      const transaction: OpenTransaction = {
        commit: Effect.interruptible(retryBusy(exec("COMMIT"))),
        rollback: exec("ROLLBACK"),
      };

      const open = () =>
        Effect.uninterruptibleMask((restore) =>
          restore(retryBusy(exec("BEGIN IMMEDIATE"))).pipe(
            Effect.andThen(
              execute(createStateTable(sqliteDialect)).pipe(
                Effect.onError(() =>
                  exec("ROLLBACK").pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "Rolling back the transaction that failed to open failed",
                    }),
                  ),
                ),
              ),
            ),
            Effect.as(transaction),
          ),
        );

      return SqlDriver.of({
        dialect: sqliteDialect,
        execute,
        query: (statement) =>
          retryBusy(attempt(() => prepare(statement).all(...bindable(statement)))),
        open,
      });
    }),
  );
