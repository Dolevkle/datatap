import { attemptPromise } from "@datatap/core/internal";
import { decimalOf, integerOf, isoTimestamptz, SqlReader } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { DuckDBTypeId } from "@duckdb/node-api";
import type { Json } from "@duckdb/node-api";
import { Effect, Layer, Predicate } from "effect";

import { DuckdbConnection } from "./connection.ts";
import type { DuckdbLocation } from "./connection.ts";
import { duckdbDialect } from "./dialect.ts";

const INT64_MIN = -(2n ** 63n);

const INT64_MAX = 2n ** 63n - 1n;

const integerText = (text: string): SourceValue => {
  const value = BigInt(text);

  return value >= INT64_MIN && value <= INT64_MAX ? integerOf(value) : text;
};

const textual =
  (decode: (text: string) => SourceValue) =>
  (value: Json): SourceValue =>
    Predicate.isString(value) ? decode(value) : value;

const DECODERS: Partial<Record<DuckDBTypeId, (value: Json) => SourceValue>> = {
  [DuckDBTypeId.BIGINT]: textual(integerText),
  [DuckDBTypeId.UBIGINT]: textual(integerText),
  [DuckDBTypeId.HUGEINT]: textual(integerText),
  [DuckDBTypeId.DECIMAL]: textual(decimalOf),
  [DuckDBTypeId.TIMESTAMP_TZ]: textual(isoTimestamptz),
};

export const duckdbReader = (location: DuckdbLocation) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const { connection } = yield* DuckdbConnection;

      return SqlReader.of({
        dialect: duckdbDialect,
        query: (statement) =>
          attemptPromise(async () => {
            const result = await connection.runAndReadAll(statement.sql, [...statement.values]);
            const decoders = result.columnTypes().map((type) => DECODERS[type.typeId]);
            const names = result.columnNames();

            return result
              .getRowObjectsJson()
              .map((row): SourceRow =>
                Object.fromEntries(
                  names.map((name, index) => [
                    name,
                    decoders[index]?.(row[name] ?? null) ?? row[name] ?? null,
                  ]),
                ),
              );
          }),
      });
    }),
  ).pipe(Layer.provide(DuckdbConnection.layer(location)));
