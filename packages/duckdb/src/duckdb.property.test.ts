import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { duckdb } from "./duckdb.ts";
import { memoryDatabase, select } from "./duckdb.test-utils.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const MAX_INT64 = 2n ** 63n - 1n;

const MIN_INT64 = -(2n ** 63n);

const Int64 = Schema.Struct({
  power: intBetween(0, 63),
  offset: intBetween(-2, 2),
  negative: Schema.Boolean,
});

const toInt64 = ({ power, offset, negative }: typeof Int64.Type) => {
  const magnitude = 2n ** BigInt(power) + BigInt(offset);
  const value = negative ? -magnitude : magnitude;

  if (value > MAX_INT64) {
    return MAX_INT64;
  }

  return value < MIN_INT64 ? MIN_INT64 : value;
};

describe("duckdb merge tables keyed by 64-bit integers", () => {
  it.effect.prop(
    "store every key exactly once with its last version, then write state and rerun",
    [Schema.Array(Int64).check(Schema.isMinLength(1), Schema.isMaxLength(5))],
    ([keys]) =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;
        const ids = keys.map(toInt64);
        const tap = datatap({ destination: duckdb({ instance }) });
        const accounts = resource("accounts", {
          write: "merge",
          primaryKey: "id",
          load: () => ids.map((id, version) => ({ id, version })),
        });
        const marker = resource("marker", { load: () => [{ id: 1 }] });

        yield* Effect.promise(() => tap.run([accounts, marker]));
        yield* Effect.promise(() => tap.run(accounts));

        const stored = yield* Effect.promise(() =>
          select(connection, "SELECT id, version FROM accounts ORDER BY id"),
        );
        const states = yield* Effect.promise(() =>
          select(connection, "SELECT table_name FROM _datatap_state ORDER BY table_name"),
        );
        const lastVersion = new Map(ids.map((id, version) => [id, BigInt(version)]));

        expect({ stored, states }).toStrictEqual({
          stored: [...lastVersion]
            .toSorted(([left], [right]) => (left < right ? -1 : 1))
            .map(([id, version]) => ({ id: String(id), version: String(version) })),
          states: [{ table_name: "accounts" }, { table_name: "marker" }],
        });
      }),
    { arbitrary: { runs: 40, size: 30 } },
  );
});

const Moment = Schema.Struct({
  seconds: intBetween(-2_000_000_000, 4_000_000_000),
  micros: intBetween(0, 999_999),
  nanos: intBetween(0, 999),
  offsetMinutes: Schema.Literals([0, 60, -300, 330, 345, -720, 840]),
  digits: intBetween(0, 9),
  separator: Schema.Literals(["T", "t", " "]),
  zulu: Schema.Literals(["Z", "z"]),
});

type Moment = typeof Moment.Type;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const truncatedMicros = ({ micros, digits }: Moment) =>
  digits >= 6 ? micros : micros - (micros % 10 ** (6 - digits));

const spell = (moment: Moment) => {
  const local = new Date((moment.seconds + moment.offsetMinutes * 60) * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", moment.separator);
  const fraction = (
    String(moment.micros).padStart(6, "0") + String(moment.nanos).padStart(3, "0")
  ).slice(0, moment.digits);
  const minutes = Math.abs(moment.offsetMinutes);
  const zone =
    moment.offsetMinutes === 0
      ? moment.zulu
      : `${moment.offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;

  return `${local}${fraction === "" ? "" : `.${fraction}`}${zone}`;
};

const epochMicros = (moment: Moment) =>
  BigInt(moment.seconds) * 1_000_000n + BigInt(truncatedMicros(moment));

describe("duckdb timestamps", () => {
  it.effect.prop(
    "are stored as the instant they spell, whatever the offset, separator, letter case and precision, and a missing one as null",
    [Schema.Array(Moment).check(Schema.isMinLength(1), Schema.isMaxLength(6))],
    ([moments]) =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;

        yield* Effect.promise(() =>
          datatap({ destination: duckdb({ instance }) }).run(
            resource("events", {
              load: () => [
                ...moments.map((moment) => ({ at: spell(moment) })),
                { note: "no time" },
              ],
            }),
          ),
        );

        const stored = yield* Effect.promise(() =>
          select(
            connection,
            'SELECT epoch_us("at") AS micros FROM events ORDER BY "at" NULLS LAST',
          ),
        );

        expect(stored.map((row) => row["micros"])).toStrictEqual([
          ...moments
            .map(epochMicros)
            .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
            .map(String),
          null,
        ]);
      }),
    { arbitrary: { runs: 60, size: 30 } },
  );
});

const WellFormed = Schema.String.check(Schema.makeFilter((text: string) => text.isWellFormed()));

const Text = Schema.Union([
  WellFormed,
  Schema.Literals(["'", '"', "\\", "?", "$1", ";", "--", "/*", "\n", "\t", "é", "日本", "🙂", ""]),
]);

describe("duckdb text", () => {
  it.effect.prop(
    "comes back exactly as stored, quotes, placeholders and all",
    [Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(6))],
    ([texts]) =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;

        yield* Effect.promise(() =>
          datatap({ destination: duckdb({ instance }) }).run(
            resource("notes", {
              load: () => texts.map((text, id) => ({ id, text: `x${text}` })),
            }),
          ),
        );

        const stored = yield* Effect.promise(() =>
          select(connection, "SELECT id, text FROM notes ORDER BY id"),
        );

        expect(stored).toStrictEqual(
          texts.map((text, id) => ({ id: String(id), text: `x${text}` })),
        );
      }),
    { arbitrary: { runs: 60, size: 30 } },
  );
});
