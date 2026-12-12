import type { TableSchema } from "@datatap/core";
import {
  AdversarialText,
  describeEdgeMoment,
  EdgeMoment,
  Int64,
  toInt64,
} from "@datatap/testing/generators";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { ClickhouseClient } from "./client.ts";
import { freshName, select, useDatabase } from "./clickhouse.test-utils.ts";
import { dropTable } from "./stage.ts";
import { insertRows } from "./insert.ts";
import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";
import { addColumn, createTable } from "./statements.ts";
import { encodeRows } from "./values.ts";

const Decimal = Schema.Struct({
  digits: Schema.Int.check(Schema.isBetween({ minimum: -(2 ** 53), maximum: 2 ** 53 })),
  exponent: Schema.Int.check(Schema.isBetween({ minimum: -320, maximum: 290 })),
});

const RowInput = Schema.Struct({
  text: Schema.NullOr(AdversarialText),
  big: Schema.NullOr(Int64),
  double: Schema.NullOr(Decimal),
  flag: Schema.NullOr(Schema.Boolean),
  at: Schema.NullOr(EdgeMoment),
  doc: Schema.NullOr(Schema.Array(Schema.Int).check(Schema.isMaxLength(3))),
});

const MICROS_PER_SECOND = 1_000_000n;

const canonical = (epochMicros: string) => {
  const micros = BigInt(epochMicros);
  const fraction = ((micros % MICROS_PER_SECOND) + MICROS_PER_SECOND) % MICROS_PER_SECOND;
  const seconds = (micros - fraction) / MICROS_PER_SECOND;

  return `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}.${fraction.toString().padStart(6, "0")}Z`;
};

const timestampOf = (moment: typeof EdgeMoment.Type) => {
  const info = describeEdgeMoment(moment);

  return info.isTimestamp ? { text: info.text, stored: canonical(info.epochMicros) } : undefined;
};

describe("table statements against ClickHouse", () => {
  const database = useDatabase();

  it.effect.prop(
    "store every value type back as the value that was written",
    [
      Schema.Literals(["append", "merge"]),
      Schema.Array(RowInput).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
    ],
    ([write, inputs]) =>
      Effect.gen(function* () {
        const { client } = database();
        const name = freshName("values");
        const table: TableSchema = {
          name,
          writeDisposition: write,
          columns: [
            { name: "id", type: "bigint", primaryKey: write === "merge" },
            { name: "text", type: "text", primaryKey: false },
            { name: "big", type: "bigint", primaryKey: false },
            { name: "double", type: "double", primaryKey: false },
            { name: "flag", type: "bool", primaryKey: false },
            { name: "at", type: "timestamp", primaryKey: false },
            { name: "doc", type: "json", primaryKey: false },
          ],
        };
        const rows = inputs.map((input, id) => ({
          id,
          text: input.text,
          big: input.big === null ? null : toInt64(input.big),
          double:
            input.double === null
              ? null
              : Number(`${input.double.digits}e${input.double.exponent}`),
          flag: input.flag,
          at: input.at === null ? undefined : timestampOf(input.at),
          doc: input.doc === null ? null : JSON.stringify(input.doc),
        }));
        const service = yield* ClickhouseClient.pipe(
          Effect.provide(ClickhouseClient.layer({ client })),
        );

        const hidden =
          write === "merge" ? ` EXCEPT (\`${VERSION_COLUMN}\`, \`${DELETED_COLUMN}\`)` : "";

        yield* service.command(createTable(name, table));
        yield* service.insert(
          insertRows(name, table, write === "merge" ? 1 : undefined),
          encodeRows(
            table,
            rows.map((row) => ({ ...row, at: row.at?.text ?? null })),
          ),
        );

        const stored = yield* Effect.promise(() =>
          select(client, `SELECT *${hidden} FROM \`${name}\` ORDER BY id`),
        );

        expect(stored.map((row) => ({ ...row }))).toStrictEqual(
          rows.map((row) => ({
            id: String(row.id),
            text: row.text,
            big: row.big === null ? null : row.big.toString(),
            double: row.double === null ? null : row.double + 0,
            flag: row.flag,
            at: row.at?.stored ?? null,
            doc: row.doc,
          })),
        );
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "create tables and stages under any name and drop them again",
    [AdversarialText],
    ([suffix]) =>
      Effect.gen(function* () {
        const { client } = database();
        const name = `${freshName("named")}${suffix}`;
        const service = yield* ClickhouseClient.pipe(
          Effect.provide(ClickhouseClient.layer({ client })),
        );
        const table: TableSchema = {
          name,
          writeDisposition: "append",
          columns: [{ name: `c${suffix}`, type: "text", primaryKey: false }],
        };
        const present = (listed: string) =>
          service.query(
            "SELECT name FROM system.tables WHERE database = currentDatabase() AND name = {name:String}",
            { name: listed },
          );

        yield* service.command(createTable(name, table));
        const created = yield* present(name);
        yield* service.command(dropTable(name));
        const dropped = yield* present(name);

        expect([created, dropped]).toStrictEqual([[{ name }], []]);
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "keep a missing key as missing in a table that does not merge, and a double key exactly in one that does",
    [
      Schema.Literals(["append", "replace"]),
      Schema.Array(Schema.NullOr(Int64)).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
      Decimal,
    ],
    ([write, keys, decimal]) =>
      Effect.gen(function* () {
        const { client } = database();
        const service = yield* ClickhouseClient.pipe(
          Effect.provide(ClickhouseClient.layer({ client })),
        );
        const open: TableSchema = {
          name: freshName("keys"),
          writeDisposition: write,
          columns: [
            { name: "id", type: "bigint", primaryKey: true },
            { name: "n", type: "bigint", primaryKey: false },
          ],
        };
        const merged: TableSchema = {
          name: freshName("double_key"),
          writeDisposition: "merge",
          columns: [{ name: "d", type: "double", primaryKey: true }],
        };
        const double = Number(`${decimal.digits}e${decimal.exponent}`);

        yield* service.command(createTable(open.name, open));
        yield* service.insert(
          insertRows(open.name, open),
          encodeRows(
            open,
            keys.map((key, n) => ({ id: key === null ? null : toInt64(key), n })),
          ),
        );
        yield* service.command(createTable(merged.name, merged));
        yield* service.insert(
          insertRows(merged.name, merged, 1),
          encodeRows(merged, [{ d: double }]),
        );

        const stored = yield* Effect.promise(() =>
          select(client, `SELECT id, n FROM \`${open.name}\` ORDER BY n`),
        );
        const storedDouble = yield* Effect.promise(() =>
          select(client, `SELECT d FROM \`${merged.name}\``),
        );

        expect([stored, storedDouble]).toStrictEqual([
          keys.map((key, n) => ({
            id: key === null ? null : toInt64(key).toString(),
            n: String(n),
          })),
          [{ d: double + 0 }],
        ]);
      }),
    { arbitrary: { runs: 20 } },
  );

  it.effect.prop(
    "add a column that reads as missing for the rows already there, even for a key column",
    [Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]), Schema.Boolean],
    ([type, primaryKey]) =>
      Effect.gen(function* () {
        const { client } = database();
        const service = yield* ClickhouseClient.pipe(
          Effect.provide(ClickhouseClient.layer({ client })),
        );
        const name = freshName("widen");
        const table: TableSchema = {
          name,
          writeDisposition: "append",
          columns: [{ name: "id", type: "bigint", primaryKey: false }],
        };

        yield* service.command(createTable(name, table));
        yield* service.insert(insertRows(name, table), encodeRows(table, [{ id: 1n }]));
        yield* service.command(addColumn(name, { name: "extra", type, primaryKey }));

        expect(
          yield* Effect.promise(() => select(client, `SELECT id, extra FROM \`${name}\``)),
        ).toStrictEqual([{ id: "1", extra: null }]);
      }),
    { arbitrary: { runs: 20 } },
  );
});
