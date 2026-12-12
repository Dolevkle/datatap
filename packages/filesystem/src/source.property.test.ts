import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { BACKENDS, temporaryDirectory } from "./backends.test-utils.ts";
import { putFiles } from "./files.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import { batchesOf, csvOf, idsOf, store } from "./source.test-utils.ts";
import { filesystemSource } from "./source.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const STEMS = ["a", "a-", "a|b", "2024-01-01", "12.5", "é", "Z", "~"];

const BASE_MILLIS = 1_793_500_200_000;

const idsIn = (destination: ReturnType<typeof memory>) =>
  destination.tables().length === 0
    ? []
    : destination
        .rows("t")
        .map((row) => String(row["id"]))
        .toSorted();

describe("filesystemSource().files over files that arrive between runs", () => {
  it.effect.prop(
    "loads every row of every file exactly once, whatever the keys and the order the files arrive in",
    [
      Schema.Array(
        Schema.Array(
          Schema.Struct({
            stem: Schema.Literals(STEMS),
            rows: intBetween(0, 4),
            offset: intBetween(0, 9),
          }),
        ).check(Schema.isMaxLength(4)),
      ).check(Schema.isMaxLength(5)),
    ],
    ([runs]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const destination = memory();
        const source = filesystemSource({ storage: localDirectory(directory) });
        const expected: Array<string> = [];
        let counter = 0;

        for (const [run, arrivals] of runs.entries()) {
          putFiles(
            directory,
            arrivals.map(({ stem, rows, offset }) => {
              counter += 1;
              const ids = idsOf(`${stem}-${counter}`, rows);
              expected.push(...ids);

              return {
                key: `t/${stem}-${counter}.csv`,
                body: csvOf(ids),
                modified: new Date(BASE_MILLIS + run * 100_000 + offset * 1000),
              };
            }),
          );

          yield* Effect.promise(() =>
            datatap({ destination, batchSize: 2 }).run(
              source.files("t", { prefix: "t/", csv: { numbers: ["n"] } }),
            ),
          );

          expect(idsIn(destination)).toStrictEqual(expected.toSorted());
        }
      }).pipe(Effect.scoped),
  );
});

describe("filesystemSource().files on every storage", () => {
  for (const backend of BACKENDS) {
    it.effect.prop(
      `loads every row of every file exactly once across runs on ${backend.name}`,
      [
        Schema.Array(Schema.Array(intBetween(0, 3)).check(Schema.isMaxLength(3))).check(
          Schema.isMaxLength(4),
        ),
      ],
      ([runs]) =>
        Effect.gen(function* () {
          const storage = yield* backend.open;
          const destination = memory();
          const source = filesystemSource({ storage });
          const expected: Array<string> = [];
          let counter = 0;

          for (const arrivals of runs) {
            for (const rows of arrivals) {
              counter += 1;
              const ids = idsOf(`f${counter}`, rows);
              expected.push(...ids);
              yield* Effect.promise(() =>
                store(storage, `t/f${String(counter).padStart(4, "0")}.csv`, csvOf(ids)),
              );
            }

            yield* Effect.promise(() =>
              datatap({ destination }).run(source.files("t", { prefix: "t/" })),
            );

            expect(idsIn(destination)).toStrictEqual(expected.toSorted());
          }
        }).pipe(Effect.scoped),
      { arbitrary: { runs: backend.runs.source } },
    );
  }
});

const ORDER = [2, 0, 1];

describe("a run that is cut and resumed", () => {
  it.effect.prop(
    "delivers every row exactly once, wherever the cut falls",
    [
      Schema.Array(Schema.Literals([0, 1, 3, 999, 1000, 1001, 2500])).check(Schema.isMaxLength(3)),
      intBetween(0, 12),
    ],
    ([sizes, cutAt]) =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        putFiles(
          directory,
          sizes.map((rows, index) => ({
            key: `t/f${index}.csv`,
            body: csvOf(idsOf(`f${index}`, rows)),
            modified: new Date(BASE_MILLIS + (ORDER[index] ?? 0) * 1000),
          })),
        );
        const resource = filesystemSource({ storage: localDirectory(directory) }).files("t", {
          prefix: "t/",
        });

        const whole = yield* Effect.promise(() => batchesOf(resource, undefined));
        const cut = Math.min(cutAt, whole.length);
        const delivered = whole.slice(0, cut);
        const resumeFrom = delivered.at(-1)?.position;
        const rest = yield* Effect.promise(() => batchesOf(resource, resumeFrom));

        expect([...delivered, ...rest].flatMap(({ ids }) => ids)).toStrictEqual(
          sizes
            .flatMap((rows, index) => idsOf(`f${index}`, rows).map((id) => ({ id, index })))
            .toSorted((left, right) => (ORDER[left.index] ?? 0) - (ORDER[right.index] ?? 0))
            .map(({ id }) => id),
        );
        expect(whole.map(({ ids }) => ids.length).every((length) => length <= 1000)).toBe(true);
      }).pipe(Effect.scoped),
  );
});
