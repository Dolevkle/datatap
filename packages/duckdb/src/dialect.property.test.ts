import { describe, expect, it } from "@effect/vitest";
import { addColumn, createTable } from "@datatap/sql";
import { Effect, Schema } from "effect";

import { duckdbDialect } from "./dialect.ts";
import { memoryDatabase, select } from "./duckdb.test-utils.ts";

const STORED_TYPE = {
  text: "VARCHAR",
  bigint: "BIGINT",
  double: "DOUBLE",
  bool: "BOOLEAN",
  timestamp: "TIMESTAMP WITH TIME ZONE",
  json: "JSON",
} as const;

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const events = {
  name: "events",
  writeDisposition: "append",
  columns: [{ name: "k", type: "bigint", primaryKey: false }],
} as const;

describe("the DuckDB dialect", () => {
  it.effect.prop(
    "adds a column under its exact name with the native type of its column type",
    [Schema.String.check(Schema.isMaxLength(12)), ColumnType],
    ([spelled, type]) =>
      Effect.gen(function* () {
        const { connection } = yield* memoryDatabase;
        const name = `c ${spelled.replaceAll("\u0000", "").toWellFormed()}`;

        yield* Effect.promise(() => connection.run(createTable(duckdbDialect, events).sql));
        yield* Effect.promise(() =>
          connection.run(addColumn(duckdbDialect, events, { name, type, primaryKey: false }).sql),
        );

        const columns = yield* Effect.promise(() =>
          select(
            connection,
            "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'events' ORDER BY ordinal_position",
          ),
        );

        expect(columns.at(-1)).toStrictEqual({ column_name: name, data_type: STORED_TYPE[type] });
      }),
    { arbitrary: { runs: 45 } },
  );
});
