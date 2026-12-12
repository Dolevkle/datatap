import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { parquetWriteBuffer } from "hyparquet-writer";

import { temporaryDirectory } from "./backends.test-utils.ts";
import { encodeCsv, Layout, Table, tableOf } from "./csv.test-utils.ts";
import { DECODERS } from "./decoders.ts";
import { putFiles, settingsOf } from "./files.test-utils.ts";
import type { DecodeSettings, FileRef, SourceFormat } from "./kinds.ts";
import { localDirectory } from "./local-directory.ts";
import { fileReader } from "./reader.ts";

const decodeFile = (
  directory: string,
  format: SourceFormat,
  key: string,
  size: number,
  settings: DecodeSettings,
) => {
  const file: FileRef = { key, location: `${directory}/${key}`, size };

  return Stream.runCollect(DECODERS[format](file, settings)).pipe(
    Effect.provide(fileReader(localDirectory(directory))),
  );
};

const bytes = (text: string) => new TextEncoder().encode(text);

const JsonValue = Schema.Union([
  Schema.String,
  Schema.Boolean,
  Schema.Null,
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
  Schema.Literals([0.5, -2.25, 1e-7, 1e21]),
]);

const chunkSizes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

describe("the CSV decoder", () => {
  it.effect.prop(
    "reads the same rows from any chunk size, with or without a byte order mark",
    [Table, Layout, chunkSizes, Schema.Boolean],
    ([cells, { delimiter, newline, trailingNewline }, chunkSize, bom]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const table = tableOf(cells);
        const width = Math.max(1, ...table.map((record) => record.length));
        const header = Array.from({ length: width }, (_, index) => `c${index}`);
        const body = bytes(
          `${bom ? "﻿" : ""}${encodeCsv([header, ...table], delimiter, newline, trailingNewline)}`,
        );
        putFiles(directory, [{ key: "t/a.csv", body }]);

        const rows = yield* decodeFile(
          directory,
          "csv",
          "t/a.csv",
          body.length,
          settingsOf(chunkSize, { delimiter }),
        );

        expect(rows).toStrictEqual(
          table.map((record) =>
            Object.fromEntries(
              header.map((name, index) => [
                name,
                record[index] === undefined || record[index] === "" ? null : record[index],
              ]),
            ),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("names the file and the record of a row with more cells than the header", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes("a,b\n1,2\n\n3,4,5\n");
      putFiles(directory, [{ key: "t/a.csv", body }]);

      const failure = yield* decodeFile(
        directory,
        "csv",
        "t/a.csv",
        body.length,
        settingsOf(4),
      ).pipe(Effect.flip);

      expect(failure).toMatchObject({
        _tag: "FileReadError",
        kind: "data",
        key: "t/a.csv",
        message: `${directory}/t/a.csv record 3 has 3 cells but the header has 2.`,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the record of a quote that is never closed", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes('a\n1\n"2\n');
      putFiles(directory, [{ key: "t/a.csv", body }]);

      const failure = yield* decodeFile(
        directory,
        "csv",
        "t/a.csv",
        body.length,
        settingsOf(3),
      ).pipe(Effect.flip);

      expect(failure).toMatchObject({
        kind: "data",
        message: `${directory}/t/a.csv record 3 opens a quote that is never closed.`,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("takes the header from the option and reads numbers only in the named columns", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes("1;007\n9007199254740993;x;extra\n".replace(";x;extra", ";x"));
      putFiles(directory, [{ key: "t/a.csv", body }]);

      const rows = yield* decodeFile(
        directory,
        "csv",
        "t/a.csv",
        body.length,
        settingsOf(5, { delimiter: ";", header: ["id", "code"], numbers: new Set(["id"]) }),
      );

      expect(rows).toStrictEqual([
        { id: 1, code: "007" },
        { id: 9_007_199_254_740_993n, code: "x" },
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("the JSON Lines decoder", () => {
  it.effect.prop(
    "reads the same objects from any chunk size and line ending, skipping blank lines",
    [
      Schema.Array(Schema.Record(Schema.String, JsonValue)).check(Schema.isMaxLength(6)),
      Schema.Literals(["\n", "\r\n"]),
      chunkSizes,
    ],
    ([objects, newline, chunkSize]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const body = bytes(
          objects.map((object) => `${JSON.stringify(object)}${newline}${newline}`).join(""),
        );
        putFiles(directory, [{ key: "t/a.jsonl", body }]);

        const rows = yield* decodeFile(
          directory,
          "jsonl",
          "t/a.jsonl",
          body.length,
          settingsOf(chunkSize),
        );

        expect(rows).toEqual(objects);
      }).pipe(Effect.scoped),
  );

  it.effect("reads the last line without a newline, and integers beyond a number as bigints", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const body = bytes('{"id":1,"big":9007199254740993,"f":1.5}\n{"id":2,"é":"日"}');
      putFiles(directory, [{ key: "t/a.jsonl", body }]);

      const rows = yield* decodeFile(directory, "jsonl", "t/a.jsonl", body.length, settingsOf(7));

      expect(rows).toStrictEqual([
        { id: 1, big: 9_007_199_254_740_993n, f: 1.5 },
        { id: 2, é: "日" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("names the file and the line of a line that is not a JSON object", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const cases = [
        ["is not valid JSON", '{"a":1}\n{oops\n'],
        ["is not a JSON object", '{"a":1}\n[1]\n'],
        ["is not a JSON object", '{"a":1}\n"text"\n'],
      ] as const;

      for (const [index, [reason, text]] of cases.entries()) {
        const body = bytes(text);
        putFiles(directory, [{ key: `t/${index}.jsonl`, body }]);

        const failure = yield* decodeFile(
          directory,
          "jsonl",
          `t/${index}.jsonl`,
          body.length,
          settingsOf(3),
        ).pipe(Effect.flip);

        expect(failure).toMatchObject({ kind: "data", key: `t/${index}.jsonl` });
        expect(failure.message).toContain(`${directory}/t/${index}.jsonl line 2 ${reason}`);
      }
    }).pipe(Effect.scoped),
  );
});

describe("the Parquet decoder", () => {
  it.effect.prop(
    "reads every row of a file with any number of row groups, in order",
    [
      Schema.Array(
        Schema.Struct({
          id: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
          name: Schema.String.check(Schema.isMaxLength(5)).check(
            Schema.makeFilter((text: string) => text.isWellFormed()),
          ),
        }),
      ).check(Schema.isMaxLength(12)),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
    ],
    ([rows, rowGroupSize]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const body = new Uint8Array(
          parquetWriteBuffer({
            columnData: [
              { name: "id", data: rows.map((row) => row.id), type: "INT32" },
              { name: "name", data: rows.map((row) => row.name), type: "STRING" },
            ],
            rowGroupSize,
          }),
        );
        putFiles(directory, [{ key: "t/a.parquet", body }]);

        const decoded = yield* decodeFile(
          directory,
          "parquet",
          "t/a.parquet",
          body.length,
          settingsOf(1),
        );

        expect(decoded).toEqual(rows);
      }).pipe(Effect.scoped),
  );
});
