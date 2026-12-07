import { attempt } from "@datatap/core/internal";
import { integerOf, SqlReader } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { Effect, Layer, Predicate } from "effect";
import type { SQLOutputValue } from "node:sqlite";

import { retryWhileBusy } from "./busy.ts";
import { SqliteDatabase } from "./connection.ts";
import type { SqliteLocation } from "./connection.ts";
import { sqliteDialect } from "./dialect.ts";
import { bindable, prepared } from "./statements.ts";

const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const decodeValue = (value: SQLOutputValue): SourceValue => {
  if (typeof value === "bigint") {
    return integerOf(value);
  }

  return Predicate.isUint8Array(value) ? hexOf(value) : value;
};

const decodeRow = (row: Record<string, SQLOutputValue>): SourceRow =>
  Object.fromEntries(Object.entries(row).map(([column, value]) => [column, decodeValue(value)]));

export const sqliteReader = (location: SqliteLocation, busyTimeoutMs: number) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const database = yield* SqliteDatabase;
      const retryBusy = retryWhileBusy(busyTimeoutMs);

      return SqlReader.of({
        dialect: sqliteDialect,
        query: (statement) =>
          retryBusy(
            attempt(() =>
              prepared(database, statement)
                .all(...bindable(statement))
                .map(decodeRow),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(SqliteDatabase.layer(location)));
