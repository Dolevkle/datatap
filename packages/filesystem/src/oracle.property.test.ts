import { datatap, resource } from "@datatap/core";
import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { BACKENDS, temporaryDirectory } from "./backends.test-utils.ts";
import type { FileFormat } from "./encoding.ts";
import { filesystem } from "./filesystem.ts";
import { committedFiles } from "./state.ts";
import type { Storage } from "./storage.ts";

const FORMATS: ReadonlyArray<FileFormat> = ["jsonl", "parquet"];

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const BASE_MILLIS = 1_793_500_200_000;

const Spelling = Schema.Struct({
  separator: Schema.Literals(["T", " ", "t"]),
  offsetMinutes: Schema.Literals([0, -300, 60, 345]),
  zone: Schema.Literals(["Z", "z", "colon", "no colon"]),
  fractionDigits: intBetween(0, 9),
});

const Change = Schema.Struct({
  id: intBetween(0, 8),
  text: Schema.String,
  flag: Schema.Boolean,
  bigUnits: intBetween(-1000, 1000),
  halfHours: intBetween(-48, 48),
  micros: intBetween(0, 999_999),
  spelling: Spelling,
});

type Change = typeof Change.Type;

const Run = Schema.Struct({ rows: Schema.NonEmptyArray(Change), batchSize: intBetween(1, 4) });

type Run = typeof Run.Type;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const epochMicrosOf = (change: Change) =>
  BigInt(BASE_MILLIS + change.halfHours * 1_800_000) * 1000n + BigInt(change.micros);

const zoneOf = ({ offsetMinutes, zone }: Change["spelling"]) => {
  const minutes = Math.abs(offsetMinutes);
  const hours = `${offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}`;

  if (zone === "colon" || offsetMinutes !== 0) {
    return zone === "no colon"
      ? `${hours}${twoDigits(minutes % 60)}`
      : `${hours}:${twoDigits(minutes % 60)}`;
  }

  return zone === "no colon" ? "+0000" : zone;
};

const spelled = (change: Change) => {
  const { spelling } = change;
  const local = new Date(
    BASE_MILLIS + change.halfHours * 1_800_000 + spelling.offsetMinutes * 60_000,
  )
    .toISOString()
    .slice(0, 19)
    .replace("T", spelling.separator);
  const fraction = `${String(change.micros).padStart(6, "0")}000`.slice(0, spelling.fractionDigits);
  const exact =
    spelling.fractionDigits >= 6 || change.micros % 10 ** (6 - spelling.fractionDigits) === 0;

  return { value: `${local}${fraction === "" ? "" : `.${fraction}`}${zoneOf(spelling)}`, exact };
};

const bigOf = (change: Change) => BigInt(change.bigUnits) * 4_503_599_627_370_496n + 1n;

const sourceRow = (change: Change) => ({
  id: change.id,
  text: change.text.toWellFormed(),
  flag: change.flag,
  big: bigOf(change),
  at: spelled(change).value,
});

const truncatedMicros = (change: Change) => {
  const step = 10n ** BigInt(Math.max(0, 6 - change.spelling.fractionDigits));
  const micros = epochMicrosOf(change);

  return micros - (((micros % step) + step) % step);
};

const expectedRows = (runs: ReadonlyArray<Run>) => {
  const latest = new Map<number, Change>();

  for (const change of runs.flatMap((run) => run.rows)) {
    latest.set(change.id, change);
  }

  return [...latest.values()]
    .toSorted((left, right) => left.id - right.id)
    .map((change) => ({
      id: String(change.id),
      text: change.text.toWellFormed(),
      flag: change.flag,
      big: bigOf(change).toString(),
      at: truncatedMicros(change).toString(),
    }));
};

const INTEGER_TYPE = /^U?(?:TINY|SMALL|HUGE|BIG)?INT(?:EGER)?$/;

const columnType = (format: FileFormat, type: unknown) =>
  format === "jsonl" && Predicate.isString(type) && INTEGER_TYPE.test(type) ? "an integer" : type;

const expectedTypes = (format: FileFormat) => {
  const integer = format === "jsonl" ? "an integer" : "BIGINT";

  return {
    id: integer,
    text: "VARCHAR",
    flag: "BOOLEAN",
    big: integer,
    at: "TIMESTAMP WITH TIME ZONE",
  };
};

const copyOut = async (storage: Storage, directory: string) => {
  const files = (await committedFiles(storage, "events")) ?? [];

  return Promise.all(
    files.map(async ({ key }, position) => {
      const path = join(directory, `${String(position)}-${key.split("/").at(-1) ?? ""}`);
      writeFileSync(path, (await storage.read(key))?.body ?? new Uint8Array());

      return path;
    }),
  );
};

const readerFor = (format: FileFormat, paths: ReadonlyArray<string>) => {
  const list = paths.map((path) => `'${path}'`).join(", ");

  return format === "jsonl"
    ? `read_json([${list}], format = 'newline_delimited', union_by_name = true)`
    : `read_parquet([${list}], union_by_name = true)`;
};

const duckdb = Effect.acquireRelease(
  Effect.promise(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run("SET TimeZone = 'UTC'");

    return { instance, connection };
  }),
  ({ instance, connection }) =>
    Effect.sync(() => {
      connection.closeSync();
      instance.closeSync();
    }),
);

describe.each(BACKENDS)("files on $name", (backend) => {
  describe.each(FORMATS)("written as %s", (format) => {
    it.effect.prop(
      "read back in DuckDB with the types and values that were loaded",
      [Schema.NonEmptyArray(Run)],
      ([runs]) =>
        Effect.gen(function* () {
          const storage = yield* backend.open;
          const directory = yield* temporaryDirectory;
          const { connection } = yield* duckdb;

          for (const run of runs) {
            yield* Effect.promise(() =>
              datatap({
                destination: filesystem({ storage, format }),
                batchSize: run.batchSize,
              }).run(
                resource("events", {
                  write: "merge",
                  primaryKey: "id",
                  load: () => run.rows.map(sourceRow),
                }),
              ),
            );
          }

          const source = readerFor(
            format,
            yield* Effect.promise(() => copyOut(storage, directory)),
          );
          const described = yield* Effect.promise(() =>
            connection.runAndReadAll(`DESCRIBE SELECT id, "text", flag, big, "at" FROM ${source}`),
          );
          const values = yield* Effect.promise(() =>
            connection.runAndReadAll(
              `SELECT id, "text", flag, big, epoch_us("at"::TIMESTAMPTZ) AS "at" FROM ${source} ORDER BY id`,
            ),
          );

          expect({
            types: Object.fromEntries(
              described
                .getRowObjectsJson()
                .map((row) => [row["column_name"], columnType(format, row["column_type"])]),
            ),
            rows: values.getRowObjectsJson(),
          }).toStrictEqual({ types: expectedTypes(format), rows: expectedRows(runs) });
        }).pipe(Effect.scoped),
      { arbitrary: { runs: backend.runs }, timeout: 120_000 },
    );
  });
});
