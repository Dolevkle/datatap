import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { decimalOf, integerOf, isoTimestamptz } from "./decode.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Int64 = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value >= -(2n ** 63n) && value < 2n ** 63n),
);

const Digits = (minimum: number, maximum: number) =>
  Schema.String.check(Schema.isPattern(/^[0-9]*$/)).pipe(
    Schema.check(Schema.isMinLength(minimum), Schema.isMaxLength(maximum)),
  );

describe("integerOf", () => {
  it.prop(
    "returns a number for a safe integer and the bigint itself beyond",
    [Int64],
    ([value]) => {
      const safe = value >= -(2n ** 53n) + 1n && value <= 2n ** 53n - 1n;

      expect(integerOf(value)).toStrictEqual(safe ? Number(value) : value);
    },
  );

  it.prop(
    "returns a number that is exactly the bigint for a safe integer",
    [intBetween(-1000, 1000)],
    ([value]) => {
      expect(integerOf(BigInt(value))).toBe(value);
    },
  );

  it.each([
    [2n ** 53n - 1n, 2 ** 53 - 1],
    [-(2n ** 53n) + 1n, -(2 ** 53) + 1],
    [2n ** 53n, 2n ** 53n],
    [-(2n ** 53n), -(2n ** 53n)],
  ])("draws the line at 2^53 exactly: %s", (input, expected) => {
    expect(integerOf(input)).toStrictEqual(expected);
  });
});

describe("decimalOf", () => {
  it.prop(
    "returns a number for a plain decimal of at most 15 significant digits, with the value its text says",
    [Schema.Literals(["", "-"]), Digits(1, 9).check(Schema.isMinLength(1)), Digits(0, 6)],
    ([sign, whole, fraction]) => {
      const text = `${sign}${whole}${fraction === "" ? "" : `.${fraction}`}`;

      expect(decimalOf(text)).toBe(Number(text));
    },
  );

  it.prop(
    "returns the text itself when it has more than 15 significant digits",
    [Schema.Literals(["", "-"]), Digits(16, 30), Digits(0, 5), intBetween(0, 3)],
    ([sign, digits, fraction, zeros]) => {
      const text = `${sign}${"0".repeat(zeros)}1${digits}${fraction === "" ? "" : `.${fraction}`}`;

      expect(decimalOf(text)).toBe(text);
    },
  );

  it.each([
    "1e5",
    "1E-3",
    "NaN",
    "Infinity",
    "",
    "-",
    ".5",
    "5.",
    "1,5",
    " 1",
    "1 ",
    "+1",
    "0x10",
    "1_0",
  ])("returns text that is not a plain decimal unchanged: %j", (text) => {
    expect(decimalOf(text)).toBe(text);
  });

  it.each([
    ["123456789012345", 123_456_789_012_345],
    ["1234567890123456", "1234567890123456"],
    ["0.000000000000001", 1e-15],
    ["0.0000000000000012345678901234567", "0.0000000000000012345678901234567"],
    ["000000000000000000001", 1],
    ["-12345678.1234567", -12_345_678.1234567],
  ])("counts significant digits without leading zeros: %s", (text, expected) => {
    expect(decimalOf(text)).toBe(expected);
  });
});

const two = (value: number) => String(value).padStart(2, "0");

const Moment = Schema.Struct({
  year: intBetween(1000, 9999),
  month: intBetween(1, 12),
  day: intBetween(1, 28),
  hour: intBetween(0, 23),
  minute: intBetween(0, 59),
  second: intBetween(0, 59),
  fraction: Digits(0, 9),
});

describe("isoTimestamptz", () => {
  it.prop(
    "writes a Postgres or DuckDB timestamptz as ISO 8601 with a ±HH:MM offset, keeping every digit",
    [
      Moment,
      Schema.Literals(["+", "-"]),
      intBetween(0, 14),
      Schema.Literals([-1, 0, 15, 30, 45]),
      Schema.Literals([true, false]),
    ],
    ([moment, sign, hours, minutes, colon]) => {
      const date = `${moment.year}-${two(moment.month)}-${two(moment.day)}`;
      const time = `${two(moment.hour)}:${two(moment.minute)}:${two(moment.second)}${moment.fraction === "" ? "" : `.${moment.fraction}`}`;
      const offset = `${sign}${two(hours)}${minutes < 0 ? "" : `${colon ? ":" : ""}${two(minutes)}`}`;

      expect(isoTimestamptz(`${date} ${time}${offset}`)).toBe(
        `${date}T${time}${sign}${two(hours)}:${two(Math.max(minutes, 0))}`,
      );
    },
  );

  it.prop("keeps a Z zone", [Moment], ([moment]) => {
    const body = `${moment.year}-${two(moment.month)}-${two(moment.day)}T${two(moment.hour)}:${two(moment.minute)}:${two(moment.second)}`;

    expect(isoTimestamptz(`${body}Z`)).toBe(`${body}Z`);
    expect(isoTimestamptz(`${body.replace("T", " ")}Z`)).toBe(`${body}Z`);
  });

  it.each([
    "infinity",
    "-infinity",
    "2026-01-02 03:04:05",
    "2026-01-02",
    "2026-01-02 03:04:05+02:30:15",
    "2026-01-02 03:04:05.123456+02 BC",
    "12026-01-02 03:04:05+02",
    "2026-01-02 03:04+02",
    "not a timestamp",
    "",
  ])("returns text that is not a timestamptz unchanged: %j", (text) => {
    expect(isoTimestamptz(text)).toBe(text);
  });
});
