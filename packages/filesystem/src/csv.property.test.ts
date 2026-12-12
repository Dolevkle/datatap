import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { cellValue } from "./csv.ts";
import { encodeCsv, Layout, parseIn, pieces, Table, tableOf } from "./csv.test-utils.ts";

describe("csvParser", () => {
  it.prop(
    "reads back any table of cells, whatever the delimiter, line ending and chunk split",
    [Table, Layout],
    ([cells, { delimiter, newline, trailingNewline, cuts }]) => {
      const table = tableOf(cells);
      const text = encodeCsv(table, delimiter, newline, trailingNewline);

      expect(parseIn(delimiter, pieces(text, cuts))).toStrictEqual({
        records: table,
        unterminated: false,
      });
    },
  );

  it.prop(
    "skips blank lines but keeps a record that is one quoted empty cell",
    [Table, Layout],
    ([cells, { delimiter, newline, cuts }]) => {
      const table = tableOf(cells);
      const text = `${newline}${encodeCsv(table, delimiter, newline, true)}${newline}${newline}`;

      expect(parseIn(delimiter, pieces(text, cuts)).records).toStrictEqual(table);
    },
  );

  it.prop(
    "reports a quote that is never closed",
    [Table, Layout],
    ([cells, { delimiter, newline, cuts }]) => {
      const text = `${encodeCsv(tableOf(cells), delimiter, newline, true)}"open`;

      expect(parseIn(delimiter, pieces(text, cuts)).unterminated).toBe(true);
    },
  );

  it("keeps a quote in the middle of an unquoted cell and text after a closing quote", () => {
    expect(parseIn(",", ['a"b,"c"d\n']).records).toStrictEqual([['a"b', "cd"]]);
  });
});

describe("cellValue", () => {
  it.prop(
    "reads a number column's canonical decimals as numbers and keeps every other spelling as text",
    [Schema.Finite],
    ([value]) => {
      expect(cellValue(String(value), true)).toBe(Number(String(value)));
      expect(cellValue(` ${String(value)}`, true)).toBe(` ${String(value)}`);
      expect(cellValue(String(value), false)).toBe(String(value));
    },
  );

  it.prop(
    "reads an integer beyond a number as a bigint",
    [Schema.BigInt.check(Schema.isGreaterThanBigInt(BigInt(Number.MAX_SAFE_INTEGER)))],
    ([value]) => {
      const cell = value.toString();

      expect(cellValue(cell, true)).toStrictEqual(
        String(Number(cell)) === cell ? Number(cell) : value,
      );
      expect(cellValue(`-${cell}`, true)).toStrictEqual(
        String(Number(`-${cell}`)) === `-${cell}` ? Number(`-${cell}`) : -value,
      );
    },
  );

  it.each([
    ["", null],
    ["-0", "-0"],
    ["007", "007"],
    ["1.50", "1.50"],
    ["1e3", "1e3"],
    ["Infinity", "Infinity"],
    ["NaN", "NaN"],
    ["abc", "abc"],
  ])("leaves %j as %j in a number column", (cell, expected) => {
    expect(cellValue(cell, true)).toBe(expected);
  });

  it("returns null for a missing cell", () => {
    expect(cellValue(undefined, true)).toBeNull();
  });
});
