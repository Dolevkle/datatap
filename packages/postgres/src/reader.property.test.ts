import { describe, expect, it } from "@effect/vitest";
import { SqlReader } from "@datatap/sql";
import type { SqlValue } from "@datatap/sql";
import { Effect, Schema } from "effect";
import { Pool } from "pg";
import { afterAll, beforeAll, inject } from "vite-plus/test";

import { postgresReader } from "./reader.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl, max: 2, options: "-c TimeZone=Asia/Kolkata" });
});

afterAll(async () => {
  await pool.end();
});

const valueOf = Effect.fnUntraced(
  function* (sql: string, values: ReadonlyArray<SqlValue>) {
    const reader = yield* SqlReader;
    const rows = yield* reader.query({ sql, values });

    return rows[0]?.["v"];
  },
  (effect) => Effect.provide(effect, postgresReader({ pool }, "public")),
);

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Int64 = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value >= -(2n ** 63n) && value < 2n ** 63n),
);

const Digits = (minimum: number, maximum: number) =>
  Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)).pipe(
    Schema.check(Schema.isMinLength(minimum), Schema.isMaxLength(maximum)),
  );

describe("postgres reader decoding", () => {
  it.effect.prop("returns an int8 as a number when safe and a bigint beyond", [Int64], ([value]) =>
    Effect.gen(function* () {
      const safe = value >= -(2n ** 53n) + 1n && value <= 2n ** 53n - 1n;

      expect(yield* valueOf("SELECT $1::int8 AS v", [value.toString()])).toStrictEqual(
        safe ? Number(value) : value,
      );
    }),
  );

  it.effect.prop(
    "returns an int8 at the edge of the safe range as the right type",
    [intBetween(-3, 3), Schema.Boolean],
    ([offset, negative]) =>
      Effect.gen(function* () {
        const value = (negative ? -1n : 1n) * (2n ** 53n + BigInt(offset));
        const safe = value >= -(2n ** 53n) + 1n && value <= 2n ** 53n - 1n;

        expect(yield* valueOf("SELECT $1::int8 AS v", [value.toString()])).toStrictEqual(
          safe ? Number(value) : value,
        );
      }),
  );

  it.effect.prop(
    "returns a numeric of at most 15 digits as a number",
    [Digits(1, 15), intBetween(0, 15)],
    ([digits, scale]) =>
      Effect.gen(function* () {
        const at = Math.min(scale, digits.length);
        const text = at === 0 ? digits : `${digits.slice(0, at)}.${digits.slice(at)}`;
        const result = yield* valueOf("SELECT $1::numeric AS v", [text]);

        expect(result).toBe(Number(text));
      }),
  );

  it.effect.prop(
    "returns a numeric wider than 15 digits as its exact text",
    [Digits(16, 40), intBetween(1, 15)],
    ([digits, scale]) =>
      Effect.gen(function* () {
        const text = `${digits.slice(0, scale)}.${digits.slice(scale)}`;

        expect(yield* valueOf("SELECT $1::numeric AS v", [text])).toBe(text);
      }),
  );

  it.effect.prop(
    "returns a timestamptz at microsecond precision with its session offset",
    [intBetween(-2_000_000_000, 4_000_000_000), intBetween(0, 999_999)],
    ([seconds, micros]) =>
      Effect.gen(function* () {
        const fraction = String(micros).padStart(6, "0");
        const input = `${new Date(seconds * 1000).toISOString().slice(0, 19)}.${fraction}Z`;
        const result = yield* valueOf("SELECT $1::timestamptz AS v", [input]);

        const match =
          /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?([+-]\d{2}:\d{2})$/.exec(
            typeof result === "string" ? result : "",
          );

        expect(match).not.toBeNull();

        const instant =
          BigInt(Date.parse(`${match?.[1]}${match?.[3]}`)) * 1000n +
          BigInt((match?.[2] ?? "").padEnd(6, "0"));

        expect(instant).toBe(BigInt(seconds) * 1_000_000n + BigInt(micros));
      }),
  );

  it.effect.prop(
    "returns a timestamp without zone as the server's text",
    [intBetween(0, 2_000_000_000), intBetween(0, 999_999)],
    ([seconds, micros]) =>
      Effect.gen(function* () {
        const whole = new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
        const fraction = String(micros).padStart(6, "0").replace(/0+$/, "");
        const expected = fraction === "" ? whole : `${whole}.${fraction}`;

        expect(yield* valueOf("SELECT $1::timestamp AS v", [expected])).toBe(expected);
      }),
  );

  it.effect.prop("returns a date as the server's text", [intBetween(0, 40_000)], ([days]) =>
    Effect.gen(function* () {
      const expected = new Date(days * 86_400_000).toISOString().slice(0, 10);

      expect(yield* valueOf("SELECT $1::date AS v", [expected])).toBe(expected);
    }),
  );

  it.effect.prop(
    "returns bytea as the server's hex text, never bytes",
    [Schema.Array(intBetween(0, 255)).check(Schema.isMaxLength(20))],
    ([bytes]) =>
      Effect.gen(function* () {
        const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

        expect(yield* valueOf("SELECT decode($1, 'hex') AS v", [hex])).toBe(`\\x${hex}`);
      }),
  );

  it.effect.prop(
    "returns jsonb as the parsed value",
    [
      Schema.Record(
        Schema.String.check(Schema.isPattern(/^[a-z]{1,6}$/)),
        Schema.Union([
          intBetween(1, 1000),
          Schema.Boolean,
          Schema.Null,
          Schema.String.check(Schema.isPattern(/^[ -~]*$/)),
        ]),
      ),
    ],
    ([value]) =>
      Effect.gen(function* () {
        expect(yield* valueOf("SELECT $1::jsonb AS v", [JSON.stringify(value)])).toStrictEqual(
          Object.assign({}, value),
        );
      }),
  );
});
