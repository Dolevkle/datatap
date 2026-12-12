import { compareCursorValues } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { ceilingOf, prefixOf, rowValue } from "./lineage.ts";

const BASE_MILLIS = 1_793_500_200_000;

const KEY_CHARS = Schema.Literals(["a", "b", "-", ".", "|", "/", "é", "0", "9"]);

const File = Schema.Struct({
  key: Schema.NonEmptyArray(KEY_CHARS).check(Schema.isMaxLength(4)),
  millis: Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 3 })),
  row: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
});

type File = typeof File.Type;

const nameOf = ({ key }: File) => key.join("");

const prefixOfFile = (file: File) =>
  prefixOf({ key: nameOf(file), lastModified: new Date(BASE_MILLIS + file.millis * 500) });

const valueOf = (file: File) => rowValue(prefixOfFile(file), file.row);

const sign = (left: number, right: number) => (left < right ? -1 : left > right ? 1 : 0);

const isPrefixPair = (left: File, right: File) =>
  nameOf(left) !== nameOf(right) &&
  (nameOf(left).startsWith(nameOf(right)) || nameOf(right).startsWith(nameOf(left)));

const textOrder = (left: File, right: File) =>
  sign(left.millis, right.millis) ||
  (nameOf(left) === nameOf(right)
    ? sign(left.row, right.row)
    : sign(Number(`${nameOf(left)}|` > `${nameOf(right)}|`), 0.5));

const tupleOrder = (left: File, right: File) =>
  sign(left.millis, right.millis) ||
  (nameOf(left) === nameOf(right)
    ? sign(left.row, right.row)
    : sign(Number(nameOf(left) > nameOf(right)), 0.5));

describe("the file row column", () => {
  it.prop(
    "is compared by the engine as plain text, by modified time, then key and a bar, then row",
    [File, File],
    ([left, right]) => {
      expect(compareCursorValues(valueOf(left), valueOf(right))).toBe(textOrder(left, right));
    },
  );

  it.prop(
    "orders by modified time, then key, then row, when neither key starts with the other",
    [File, File],
    ([left, right]) => {
      expect(
        isPrefixPair(left, right) ||
          compareCursorValues(valueOf(left), valueOf(right)) === tupleOrder(left, right),
      ).toBe(true);
    },
  );

  it.prop(
    "never exceeds the largest value of its file, which only the last possible row reaches",
    [File, Schema.Literals([1, 999_999_999_998, 999_999_999_999])],
    ([file, row]) => {
      const prefix = prefixOfFile(file);

      expect(compareCursorValues(rowValue(prefix, row), ceilingOf(prefix))).toBe(
        row === 999_999_999_999 ? 0 : -1,
      );
      expect(compareCursorValues(valueOf(file), ceilingOf(prefix))).toBe(-1);
    },
  );
});

it("pads the row to twelve digits and spells the time with milliseconds in UTC", () => {
  expect(
    rowValue(
      prefixOf({ key: "t/a.csv", lastModified: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) }),
      42,
    ),
  ).toBe("2026-01-02T03:04:05.000Z|t/a.csv|000000000042");
});
