import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { writeWithStatements } from "./driver.ts";
import {
  DialectSpec,
  failure,
  RowsSpec,
  TableSpec,
  dialectOf,
  rowsOf,
  tableOf,
} from "./sql.test-utils.ts";
import type { SqlStatement } from "./statement.ts";
import { writeRows } from "./tables.ts";

describe("writing rows with statements", () => {
  it.effect.prop(
    "executes the statements writeRows builds, in order, and stops at the first failure",
    [
      DialectSpec,
      TableSpec,
      RowsSpec,
      Schema.Literals(["insert", "upsert"]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 })),
    ],
    ([dialectSpec, spec, rowsSpec, mode, failAt]) =>
      Effect.gen(function* () {
        const dialect = dialectOf(dialectSpec);
        const table = tableOf(spec);
        const rows = rowsOf(table, rowsSpec);
        const expected = writeRows(dialect, table, rows, mode);
        const executed: Array<SqlStatement> = [];
        const write = writeWithStatements(dialect, (statement) =>
          executed.length === failAt
            ? Effect.fail(failure("stop"))
            : Effect.sync(() => {
                executed.push(statement);
              }),
        );

        yield* Effect.exit(write(table, rows, mode));

        expect(executed).toStrictEqual(expected.slice(0, failAt));
      }),
  );
});
