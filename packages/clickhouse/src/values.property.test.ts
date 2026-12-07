import type { TableSchema } from "@datatap/core";
import { AdversarialText, describeEdgeMoment, EdgeMoment } from "@datatap/testing/generators";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { encodeRows, encodeValue, toUtcTimestamp } from "./values.ts";

const MICROS_PER_SECOND = 1_000_000n;

const canonical = (epochMicros: string) => {
  const micros = BigInt(epochMicros);
  const fraction = ((micros % MICROS_PER_SECOND) + MICROS_PER_SECOND) % MICROS_PER_SECOND;
  const seconds = (micros - fraction) / MICROS_PER_SECOND;
  const whole = new Date(Number(seconds) * 1000).toISOString().slice(0, 19);

  return `${whole}.${fraction.toString().padStart(6, "0")}Z`;
};

const ColumnType = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

describe("toUtcTimestamp", () => {
  it.prop(
    "writes the UTC instant with six fraction digits for every spelling the engine accepts",
    [EdgeMoment],
    ([moment]) => {
      const info = describeEdgeMoment(moment);

      expect(info.isTimestamp ? toUtcTimestamp(info.text) : undefined).toBe(
        info.isTimestamp ? canonical(info.epochMicros) : undefined,
      );
    },
    { arbitrary: { runs: 500 } },
  );

  it.prop("keeps an instant that is already canonical", [EdgeMoment], ([moment]) => {
    const info = describeEdgeMoment(moment);
    const text = canonical(info.epochMicros);

    expect(info.isTimestamp ? toUtcTimestamp(text) : text).toBe(text);
  });

  it.prop("orders text the way it orders instants", [EdgeMoment, EdgeMoment], ([left, right]) => {
    const [first, second] = [describeEdgeMoment(left), describeEdgeMoment(right)];

    expect(
      first.isTimestamp && second.isTimestamp
        ? [
            toUtcTimestamp(first.text) < toUtcTimestamp(second.text),
            toUtcTimestamp(first.text) > toUtcTimestamp(second.text),
          ]
        : [false, false],
    ).toStrictEqual(
      first.isTimestamp && second.isTimestamp
        ? [
            BigInt(first.epochMicros) < BigInt(second.epochMicros),
            BigInt(first.epochMicros) > BigInt(second.epochMicros),
          ]
        : [false, false],
    );
  });

  it.each(["not a timestamp", "2026-01-02", "2026-01-02T03:04:05", "12:30:00Z", ""])(
    "returns %j unchanged",
    (text) => {
      expect(toUtcTimestamp(text)).toBe(text);
    },
  );

  it("fills missing seconds and fraction digits", () => {
    expect([
      toUtcTimestamp("2026-01-02T03:04Z"),
      toUtcTimestamp("2026-01-02 03:04:05.5+01:30"),
      toUtcTimestamp("2026-01-02t03:04:05.123456789-0230"),
    ]).toStrictEqual([
      "2026-01-02T03:04:00.000000Z",
      "2026-01-02T01:34:05.500000Z",
      "2026-01-02T05:34:05.123456Z",
    ]);
  });
});

describe("encodeValue", () => {
  it.prop(
    "turns a missing value into null for every column type",
    [ColumnType, Schema.Union([Schema.Null, Schema.Undefined])],
    ([type, value]) => {
      expect(encodeValue(type, value)).toBeNull();
    },
  );

  it.prop(
    "writes a bigint as its decimal text for every column type",
    [ColumnType, Schema.BigInt],
    ([type, value]) => {
      expect(encodeValue(type, value)).toBe(value.toString());
    },
  );

  it.prop(
    "passes values through, writes a double column as text, and changes a timestamp only in a timestamp column",
    [ColumnType, EdgeMoment, Schema.Finite, Schema.Boolean, AdversarialText],
    ([type, moment, number, flag, text]) => {
      const info = describeEdgeMoment(moment);
      const written = <A>(value: A) => (type === "double" ? String(value) : value);

      expect([
        encodeValue(type, number),
        encodeValue(type, flag),
        encodeValue(type, text),
        info.isTimestamp ? encodeValue(type, info.text) : undefined,
      ]).toStrictEqual([
        written(number),
        written(flag),
        written(text),
        info.isTimestamp
          ? type === "timestamp"
            ? canonical(info.epochMicros)
            : info.text
          : undefined,
      ]);
    },
  );
});

describe("encodeRows", () => {
  it.prop(
    "writes every column of the table in order, with null for what a row lacks, and nothing else",
    [
      Schema.Array(Schema.Literals(["a", "b", "c", "d"])).check(Schema.isMaxLength(4)),
      AdversarialText,
    ],
    ([picked, text]) => {
      const names = [...new Set(picked)];
      const table: TableSchema = {
        name: "t",
        writeDisposition: "append",
        columns: names.map((name) => ({ name, type: "text", primaryKey: false })),
      };
      const [row] = encodeRows(table, [{ a: text, z: "unknown" }]);

      expect(Object.entries(row ?? {})).toStrictEqual(
        names.map((name) => [name, name === "a" ? text : null]),
      );
    },
  );
});
