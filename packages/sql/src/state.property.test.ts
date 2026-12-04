import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { DialectSpec, dialectOf } from "./sql.test-utils.ts";
import { createStateTable, readState, writeState } from "./state.ts";

const Text = Schema.String.check(Schema.isMaxLength(12));

describe("the state table", () => {
  it.prop("is created once, keyed by table name", [DialectSpec], ([dialectSpec]) => {
    const dialect = dialectOf(dialectSpec);

    expect(createStateTable(dialect)).toStrictEqual({
      sql: `CREATE TABLE IF NOT EXISTS ${dialect.table("_datatap_state")} (table_name ${dialect.types.text} PRIMARY KEY, state ${dialect.stateTypes.state} NOT NULL, updated_at ${dialect.stateTypes.updatedAt} NOT NULL)`,
      values: [],
    });
  });

  it.prop("is read by table name as text", [DialectSpec, Text], ([dialectSpec, table]) => {
    const dialect = dialectOf(dialectSpec);

    expect(readState(dialect, table)).toStrictEqual({
      sql: `SELECT CAST(state AS TEXT) AS state FROM ${dialect.table("_datatap_state")} WHERE table_name = ${dialect.placeholder(1)}`,
      values: [table],
    });
  });

  it.prop(
    "is written by upserting the table's row with its state and time",
    [DialectSpec, Text, Text, Text],
    ([dialectSpec, table, state, updatedAt]) => {
      const dialect = dialectOf(dialectSpec);

      expect(writeState(dialect, table, state, updatedAt)).toStrictEqual({
        sql: `INSERT INTO ${dialect.table("_datatap_state")} (table_name, state, updated_at) VALUES (${dialect.placeholder(1)}, ${dialect.placeholder(2)}, ${dialect.placeholder(3)}) ON CONFLICT (table_name) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
        values: [table, state, updatedAt],
      });
    },
  );
});
