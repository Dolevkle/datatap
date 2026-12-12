import { Schema } from "effect";

import { csvParser } from "./csv.ts";
import type { CsvRecord } from "./csv.ts";

const CELL_CHARS = Schema.Literals([
  "a",
  "b",
  "é",
  "日",
  "🙂",
  " ",
  ",",
  ";",
  "\t",
  '"',
  "\r",
  "\n",
]);

const Cell = Schema.Array(CELL_CHARS).check(Schema.isMaxLength(5));

export const Table = Schema.Array(Schema.NonEmptyArray(Cell).check(Schema.isMaxLength(4))).check(
  Schema.isMaxLength(5),
);

export const Layout = Schema.Struct({
  delimiter: Schema.Literals([",", ";", "\t", "|"]),
  newline: Schema.Literals(["\n", "\r\n", "\r"]),
  trailingNewline: Schema.Boolean,
  cuts: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 400 }))),
});

export const tableOf = (table: typeof Table.Type): ReadonlyArray<CsvRecord> =>
  table.map((record) => record.map((cell) => cell.join("")));

export const encodeCsv = (
  table: ReadonlyArray<CsvRecord>,
  delimiter: string,
  newline: string,
  trailingNewline: boolean,
) => {
  const quoted = (cell: string, alone: boolean) =>
    (cell === "" && alone) || [delimiter, '"', "\r", "\n"].some((special) => cell.includes(special))
      ? `"${cell.replaceAll('"', '""')}"`
      : cell;
  const body = table
    .map((record) => record.map((cell) => quoted(cell, record.length === 1)).join(delimiter))
    .join(newline);

  return trailingNewline && table.length > 0 ? `${body}${newline}` : body;
};

export const pieces = (text: string, cuts: ReadonlyArray<number>) => {
  const bounds = [
    0,
    ...cuts.map((cut) => Math.min(cut, text.length)).toSorted((left, right) => left - right),
    text.length,
  ];

  return bounds.slice(1).map((end, index) => text.slice(bounds[index], end));
};

export const parseIn = (delimiter: string, chunks: ReadonlyArray<string>) => {
  const parser = csvParser(delimiter);
  const records = chunks.flatMap((chunk) => parser.write(chunk));
  const ended = parser.end();

  return { records: [...records, ...ended.records], unterminated: ended.unterminated };
};
