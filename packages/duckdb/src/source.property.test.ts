import { SqlReader } from "@datatap/sql";
import type { SourceValue, SqlStatement } from "@datatap/sql";
import { describe, expect, it } from "@effect/vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll } from "vite-plus/test";

import { duckdbReader } from "./reader.ts";
import { duckdbSource } from "./source.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const bigBetween = (minimum: bigint, maximum: bigint) =>
  Schema.BigInt.check(Schema.makeFilter((value: bigint) => value >= minimum && value <= maximum));

const INT64_MIN = -(2n ** 63n);

const INT64_MAX = 2n ** 63n - 1n;

const SAFE = 2n ** 53n - 1n;

const bound = (value: SourceValue | undefined) =>
  typeof value === "string" || typeof value === "number" || typeof value === "bigint"
    ? value
    : null;

let instance: DuckDBInstance;

beforeAll(async () => {
  instance = await DuckDBInstance.create(":memory:", { threads: "1" });
});

afterAll(() => {
  instance.closeSync();
});

const queried = (sql: string, parameters: SqlStatement["values"] = []) =>
  Effect.flatMap(SqlReader, (reader) => reader.query({ sql, values: parameters })).pipe(
    Effect.provide(duckdbReader({ instance })),
  );

const DECIMAL_DIGITS = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,29}$/));

const MICROS_TEXT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;

describe("the duckdb reader", () => {
  it.effect.prop(
    "returns a BIGINT as a number when safe and a bigint beyond, and that value bound back matches the stored row",
    [bigBetween(INT64_MIN, INT64_MAX)],
    ([value]) =>
      Effect.gen(function* () {
        const [row] = yield* queried(`SELECT ${value}::BIGINT AS v`);

        expect(row?.["v"]).toStrictEqual(value >= -SAFE && value <= SAFE ? Number(value) : value);

        const matched = yield* queried(`SELECT 1 AS hit WHERE ${value}::BIGINT = ?`, [
          bound(row?.["v"]),
        ]);

        expect(matched).toHaveLength(1);
      }),
  );

  it.effect.prop(
    "returns a UBIGINT within int64 as an integer and above it as text",
    [bigBetween(0n, 2n ** 64n - 1n)],
    ([value]) =>
      Effect.gen(function* () {
        const [row] = yield* queried(`SELECT ${value}::UBIGINT AS v`);

        expect(row?.["v"]).toStrictEqual(
          value > INT64_MAX ? String(value) : value <= SAFE ? Number(value) : value,
        );
      }),
  );

  it.effect.prop(
    "returns a HUGEINT within int64 as an integer and outside it as its exact text",
    [bigBetween(-(2n ** 127n), 2n ** 127n - 1n), bigBetween(INT64_MIN, INT64_MAX)],
    ([wide, narrow]) =>
      Effect.gen(function* () {
        const [row] = yield* queried(
          `SELECT ${wide}::HUGEINT AS wide, ${narrow}::HUGEINT AS narrow`,
        );

        expect(row).toStrictEqual({
          wide:
            wide >= INT64_MIN && wide <= INT64_MAX
              ? wide >= -SAFE && wide <= SAFE
                ? Number(wide)
                : wide
              : String(wide),
          narrow: narrow >= -SAFE && narrow <= SAFE ? Number(narrow) : narrow,
        });
      }),
  );

  it.effect.prop(
    "returns a DECIMAL as a number up to 15 digits and as its exact text beyond",
    [DECIMAL_DIGITS, intBetween(0, 29)],
    ([digits, wanted]) =>
      Effect.gen(function* () {
        const scale = Math.min(wanted, digits.length - 1);
        const text =
          scale === 0
            ? digits
            : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
        const [row] = yield* queried(`SELECT '${text}'::DECIMAL(${digits.length}, ${scale}) AS v`);

        expect(row?.["v"]).toStrictEqual(digits.length <= 15 ? Number(text) : text);
      }),
  );

  it.effect.prop(
    "returns a TIMESTAMPTZ as an ISO string with its fraction and zone, for the same instant",
    [intBetween(0, 4_000_000_000), intBetween(0, 999_999)],
    ([seconds, micros]) =>
      Effect.gen(function* () {
        const iso = new Date(seconds * 1000).toISOString().slice(0, 19);
        const fraction = String(micros).padStart(6, "0");
        const [row] = yield* queried(`SELECT '${iso}.${fraction}Z'::TIMESTAMPTZ AS v`);
        const match = MICROS_TEXT.exec(`${bound(row?.["v"])}`);

        expect(match).not.toBeNull();
        expect(
          BigInt(Date.parse(`${match?.[1]}${match?.[3]}`)) * 1000n +
            BigInt((match?.[2] ?? "").padEnd(6, "0")),
        ).toBe(BigInt(seconds) * 1_000_000n + BigInt(micros));

        const matched = yield* queried(
          `SELECT 1 AS hit WHERE '${iso}.${fraction}Z'::TIMESTAMPTZ = ?`,
          [bound(row?.["v"])],
        );

        expect(matched).toHaveLength(1);
      }),
  );

  it.effect.prop(
    "keeps DOUBLE, INTEGER, BOOLEAN and VARCHAR as they are, and NULL as null",
    [
      intBetween(-1000, 1000),
      intBetween(-1000, 1000),
      Schema.Boolean,
      Schema.Literals(["", "é", "日本", "🙂", "a'b"]),
    ],
    ([real, integer, flag, text]) =>
      Effect.gen(function* () {
        const [row] = yield* queried(
          `SELECT ${real + 0.25}::DOUBLE AS r, ${integer}::INTEGER AS i, ${flag}::BOOLEAN AS b, ? AS s, NULL::BIGINT AS n`,
          [text],
        );

        expect(row).toStrictEqual({ r: real + 0.25, i: integer, b: flag, s: text, n: null });
      }),
  );

  it.effect.prop(
    "returns a STRUCT as an object and a LIST as an array, nested values decoded as JSON",
    [intBetween(-1000, 1000), Schema.Array(intBetween(-1000, 1000)).check(Schema.isMaxLength(5))],
    ([field, items]) =>
      Effect.gen(function* () {
        const [row] = yield* queried(
          `SELECT {'a': ${field}, 'b': 'x'} AS s, [${items.join(", ")}]::INTEGER[] AS l`,
        );

        expect(row).toStrictEqual({ s: { a: field, b: "x" }, l: items });
      }),
  );

  it.effect.prop(
    "returns a BLOB as text, never as bytes",
    [Schema.Array(intBetween(0, 255)).check(Schema.isMaxLength(6))],
    ([bytes]) =>
      Effect.gen(function* () {
        const hex = bytes.map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
        const [row] = yield* queried(`SELECT '${hex}'::BLOB AS v`);

        expect(typeof row?.["v"]).toBe("string");
      }),
  );

  it.effect("returns TIMESTAMP, DATE and UUID as the database's own text", () =>
    Effect.gen(function* () {
      const [row] = yield* queried(
        "SELECT TIMESTAMP '2026-01-02 03:04:05.123456' AS ts, DATE '2026-01-02' AS d, '123e4567-e89b-12d3-a456-426614174000'::UUID AS u",
      );

      expect(row).toStrictEqual({
        ts: "2026-01-02 03:04:05.123456",
        d: "2026-01-02",
        u: "123e4567-e89b-12d3-a456-426614174000",
      });
    }),
  );
});

describe("duckdbSource().table", () => {
  it.prop(
    "accepts only a positive safe integer for pageSize",
    [Schema.Union([Schema.Finite, Schema.Int, Schema.Literals([0, -1, 2 ** 53, 2 ** 53 - 1])])],
    ([pageSize]) => {
      const accepted = (() => {
        try {
          duckdbSource({ path: ":memory:" }).table("items", { pageSize });

          return true;
        } catch (error) {
          return !(error instanceof TypeError);
        }
      })();

      expect(accepted).toBe(Number.isSafeInteger(pageSize) && pageSize > 0);
    },
  );
});
