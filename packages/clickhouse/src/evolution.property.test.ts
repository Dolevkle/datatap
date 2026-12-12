import type { ColumnSchema, ColumnType, Row, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, select, useDatabase } from "./clickhouse.test-utils.ts";
import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";
import { signal, tableOf } from "./transactions.test-utils.ts";

const VALUES: Readonly<
  Record<ColumnType, { readonly written: Row[string]; readonly read: string | number | boolean }>
> = {
  text: { written: "x", read: "x" },
  bigint: { written: 5n, read: "5" },
  double: { written: 1.5, read: 1.5 },
  bool: { written: true, read: true },
  timestamp: { written: "2026-01-02T03:04:05Z", read: "2026-01-02T03:04:05.000000Z" },
  json: { written: '{"a":1}', read: '{"a":1}' },
};

const Evolution = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  added: Schema.Array(
    Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});

describe("a ClickHouse transaction that adds columns", () => {
  const database = useDatabase();

  it.effect.prop(
    "widens the table when it commits, whether the columns arrive in one run or in later runs",
    [Evolution],
    ([{ write, added }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const base = tableOf(freshName("grow"), write);
        const connection = await destination().connect();
        const columns: Array<ColumnSchema> = [...base.columns];

        for (const [round, type] of added.entries()) {
          const column: ColumnSchema = { name: `c${round}`, type, primaryKey: false };
          const transaction = await connection.begin();
          const widened: TableSchema = { ...base, columns: [...columns, column] };

          await transaction.claim(base.name, signal);

          if (round === 0) {
            await transaction.applySchemaChanges([{ kind: "create-table", table: base }]);
          } else if (write === "replace") {
            await transaction.truncate(widened);
          }

          await transaction.applySchemaChanges([
            { kind: "add-columns", table: widened, columns: [column] },
          ]);
          await transaction.upsert(widened, [
            { id: BigInt(round), [column.name]: VALUES[type].written },
          ]);
          await transaction.writeState(base.name, `round-${round}`);
          await transaction.commit(signal);
          columns.push(column);
        }

        await connection.close();

        const stored = await select(
          client,
          `SELECT *${write === "merge" ? ` EXCEPT (\`${VERSION_COLUMN}\`, \`${DELETED_COLUMN}\`)` : ""} FROM \`${base.name}\`${write === "merge" ? " FINAL" : ""} ORDER BY id`,
        );
        const expected = (round: number) => {
          const cells: Array<[string, string | number | boolean | null]> = [
            ["id", String(round)],
            ["v", null],
            ...added.map((type, index): [string, string | number | boolean | null] => [
              `c${index}`,
              index === round ? VALUES[type].read : null,
            ]),
          ];

          return Object.fromEntries(cells);
        };

        expect(stored).toStrictEqual(
          (write === "replace" ? [added.length - 1] : [...added.keys()]).map(expected),
        );
      }),
    { arbitrary: { runs: 10 } },
  );
});
