import { datatap, memory } from "@datatap/core";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

import { freshName, quoted, readbackPool } from "./readback.test-utils.ts";
import { mysqlSource } from "./source.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const hexOf = (bytes: ReadonlyArray<number>) =>
  bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

const Bytes = (minimum: number, maximum: number) =>
  Schema.Array(intBetween(0, 255)).check(Schema.isMinLength(minimum), Schema.isMaxLength(maximum));

const BinaryTable = Schema.Struct({
  keys: Schema.Array(Bytes(1, 4)).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  type: Schema.Literals(["VARBINARY(8)", "BINARY(4)", "BIT(32)"]),
  as: Schema.Literals(["primaryKey", "cursor"]),
  pageSize: intBetween(1, 5),
});

const zeros = (count: number) => Array.from({ length: count }, () => 0);

const storedBytes = (type: string, bytes: ReadonlyArray<number>) =>
  type === "BINARY(4)"
    ? [...bytes, ...zeros(4 - bytes.length)]
    : type === "BIT(32)"
      ? [...zeros(4 - bytes.length), ...bytes]
      : bytes;

const loadedIds = async (
  type: string,
  ascending: ReadonlyArray<unknown>,
  keyedBy: "primaryKey" | "cursor",
  pageSize: number,
) => {
  const database = freshName("keyed");
  const half = keyedBy === "cursor" ? Math.ceil(ascending.length / 2) : ascending.length;
  const insert = (from: number, to: number) =>
    from === to
      ? Promise.resolve()
      : admin.query(`INSERT INTO ${quoted(database)}.items (id, n) VALUES ?`, [
          ascending.slice(from, to).map((id, offset) => [id, from + offset]),
        ]);
  const destination = memory();
  const tap = datatap({ destination });
  const items = mysqlSource({ uri: mysqlUrl, database }).table(
    "items",
    keyedBy === "primaryKey"
      ? { primaryKey: "id", pageSize }
      : { primaryKey: "n", cursor: { field: "id" }, pageSize },
  );

  await admin.query(`CREATE DATABASE ${quoted(database)}`);

  try {
    await admin.query(
      `CREATE TABLE ${quoted(database)}.items (id ${type} NOT NULL, n INT NOT NULL, PRIMARY KEY (${keyedBy === "primaryKey" ? "id" : "n"}))`,
    );
    await insert(0, half);
    await tap.run(items);
    await insert(half, ascending.length);
    await (half < ascending.length ? tap.run(items) : undefined);
  } finally {
    await admin.query(`DROP DATABASE ${quoted(database)}`);
  }

  return destination.rows("items").map((row) => row["id"]);
};

describe("a MySQL source table keyed by binary values", () => {
  it.effect.prop(
    "loads every row exactly once, across pages and incremental runs",
    [BinaryTable],
    ([table]) =>
      Effect.promise(async () => {
        const ascending = [
          ...new Set(table.keys.map((bytes) => hexOf(storedBytes(table.type, bytes)))),
        ].toSorted();
        const ids = await loadedIds(
          table.type,
          ascending.map((hex) => Buffer.from(hex, "hex")),
          table.as,
          table.pageSize,
        );

        expect(ids.map(String).toSorted()).toStrictEqual(ascending.map((hex) => `\\x${hex}`));
      }),
    { arbitrary: { runs: 25 } },
  );
});

const FloatTable = Schema.Struct({
  tenths: Schema.Array(intBetween(-10_000_000, 10_000_000)).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(12),
  ),
  as: Schema.Literals(["primaryKey", "cursor"]),
  pageSize: intBetween(1, 5),
});

describe("a MySQL source table keyed by FLOAT values", () => {
  it.effect.prop(
    "loads every row exactly once, as the stored single-precision value",
    [FloatTable],
    ([table]) =>
      Effect.promise(async () => {
        const ascending = [
          ...new Set(table.tenths.map((tenth) => Math.fround(tenth / 10 + 0.05))),
        ].toSorted((left, right) => left - right);
        const ids = await loadedIds("FLOAT", ascending, table.as, table.pageSize);

        expect(ids.map(Number).toSorted((left, right) => left - right)).toStrictEqual(ascending);
      }),
    { arbitrary: { runs: 25 } },
  );
});
