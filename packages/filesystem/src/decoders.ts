import { attemptPromise, run } from "@datatap/core/internal";
import type { DriverError } from "@datatap/core/internal";
import { Effect, Predicate, Stream } from "effect";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";

import { cellValue, csvParser } from "./csv.ts";
import type { CsvRecord } from "./csv.ts";
import type { FileReadError } from "./errors.ts";
import { asyncBuffer, safeIntegers } from "./bytes.ts";
import { dataFault } from "./kinds.ts";
import type { DecodeSettings, FileRef, SourceFormat } from "./kinds.ts";
import { FileReader } from "./reader.ts";

type Rows = Stream.Stream<object, DriverError | FileReadError, FileReader>;

const textChunks = (file: FileRef, chunkSize: number) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { range } = yield* FileReader;
      const decoder = new TextDecoder();
      const body = Stream.unfold(0, (offset) =>
        offset >= file.size
          ? Effect.undefined
          : range(file.key, offset, Math.min(offset + chunkSize, file.size)).pipe(
              Effect.map(
                (bytes) => [decoder.decode(bytes, { stream: true }), offset + chunkSize] as const,
              ),
            ),
      );

      return Stream.concat(
        body,
        Stream.suspend(() => Stream.make(decoder.decode())),
      );
    }),
  );

const csvRows = (file: FileRef, { csv, chunkSize }: DecodeSettings): Rows =>
  Stream.unwrap(
    Effect.sync(() => {
      const parser = csvParser(csv.delimiter);
      let header = csv.header;
      let seen = 0;

      const convert = Effect.fnUntraced(function* (records: ReadonlyArray<CsvRecord>) {
        const rows: Array<object> = [];

        for (const record of records) {
          seen += 1;

          if (header === undefined) {
            if (new Set(record).size !== record.length) {
              return yield* dataFault(
                file,
                `${file.location} names a column twice in its header.`,
                "Rename one of the columns, or give csv.header the columns of the file.",
              );
            }

            header = record;
            continue;
          }

          if (record.length > header.length) {
            return yield* dataFault(
              file,
              `${file.location} record ${seen} has ${record.length} cells but the header has ${header.length}.`,
              "Quote any cell that contains the delimiter, or give csv.header the columns of the file.",
            );
          }

          rows.push(
            Object.fromEntries(
              header.map((name, index) => [name, cellValue(record[index], csv.numbers.has(name))]),
            ),
          );
        }

        return rows;
      });

      const tail = Effect.suspend(() => {
        const ended = parser.end();

        return ended.unterminated
          ? Effect.fail(
              dataFault(
                file,
                `${file.location} record ${seen + 1} opens a quote that is never closed.`,
                'Close the quote, or double it ("") where the cell holds a quote.',
              ),
            )
          : convert(ended.records);
      });

      return Stream.concat(
        Stream.mapEffect(textChunks(file, chunkSize), (chunk) => convert(parser.write(chunk))),
        Stream.fromEffect(tail),
      ).pipe(Stream.flattenIterable);
    }),
  );

const jsonlRows = (file: FileRef, { chunkSize }: DecodeSettings): Rows =>
  Stream.unwrap(
    Effect.sync(() => {
      let rest = "";
      let line = 0;

      const convert = Effect.fnUntraced(function* (lines: ReadonlyArray<string>) {
        const rows: Array<object> = [];

        for (const text of lines) {
          line += 1;

          if (text.trim() === "") {
            continue;
          }

          const parsed = yield* Effect.try({
            try: () => {
              const value: unknown = JSON.parse(text, safeIntegers);

              return Predicate.isObject(value) ? value : undefined;
            },
            catch: (cause) =>
              dataFault(
                file,
                `${file.location} line ${line} is not valid JSON: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
              ),
          });

          if (parsed === undefined) {
            return yield* dataFault(
              file,
              `${file.location} line ${line} is not a JSON object.`,
              "Write one JSON object per line.",
            );
          }

          rows.push(parsed);
        }

        return rows;
      });

      return Stream.concat(
        Stream.mapEffect(textChunks(file, chunkSize), (chunk) => {
          const lines = `${rest}${chunk}`.split("\n");
          rest = lines.pop() ?? "";

          return convert(lines);
        }),
        Stream.fromEffect(Effect.suspend(() => convert([rest]))),
      ).pipe(Stream.flattenIterable);
    }),
  );

const parquetRows = (file: FileRef): Rows =>
  Stream.unwrap(
    Effect.gen(function* () {
      const reader = yield* FileReader;
      const buffer = asyncBuffer(file.size, (start, end) =>
        run(reader.range(file.key, start, end)),
      );
      const metadata = yield* attemptPromise(() => parquetMetadataAsync(buffer));
      const groups: Array<readonly [number, number]> = [];
      let rowEnd = 0;

      for (const group of metadata.row_groups) {
        groups.push([rowEnd, rowEnd + Number(group.num_rows)]);
        rowEnd += Number(group.num_rows);
      }

      return Stream.fromIterable(groups).pipe(
        Stream.mapEffect(([rowStart, rowEnd]) =>
          attemptPromise(() => parquetReadObjects({ file: buffer, metadata, rowStart, rowEnd })),
        ),
        Stream.flattenIterable,
      );
    }),
  );

export const DECODERS: Readonly<
  Record<SourceFormat, (file: FileRef, settings: DecodeSettings) => Rows>
> = { csv: csvRows, jsonl: jsonlRows, parquet: parquetRows };
