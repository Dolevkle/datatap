import { describe, expect, it } from "@effect/vitest";
import { addColumn } from "@datatap/sql";
import { Schema } from "effect";

import { postgresDialect } from "./dialect.ts";
import { quote } from "./identifiers.ts";

const NATIVE_TYPE = {
  text: "text",
  bigint: "bigint",
  double: "double precision",
  bool: "boolean",
  timestamp: "timestamptz",
  json: "jsonb",
} as const;

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

const tickets = { name: "tickets", writeDisposition: "append", columns: [] } as const;

describe("the Postgres dialect", () => {
  it.prop(
    "adds a column under its quoted name with the native type of its column type, in the table's schema",
    [Schema.String, Schema.String, ColumnType],
    ([schema, name, type]) => {
      expect(
        addColumn(postgresDialect(schema), tickets, { name, type, primaryKey: false }),
      ).toStrictEqual({
        sql: `ALTER TABLE ${quote(schema)}."tickets" ADD COLUMN ${quote(name)} ${NATIVE_TYPE[type]}`,
        values: [],
      });
    },
  );
});
