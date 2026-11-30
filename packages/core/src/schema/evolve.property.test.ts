import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { TimestampSpelling, spellInstant } from "../property.test-utils.ts";
import { memory } from "../memory.ts";
import { createPipeline } from "../pipeline.ts";
import { defineResource } from "../resource.ts";
import type { ColumnSchema } from "./types.ts";

const KEYS = ["a", "b", "c"] as const;

const Value = Schema.Union([
  Schema.String.check(Schema.isPattern(/^[a-z ]{0,6}$/)),
  Schema.Int,
  Schema.Finite.check(Schema.makeFilter((value) => !Number.isSafeInteger(value))),
  Schema.Boolean,
  TimestampSpelling,
  Schema.Null,
]);

const Batch = Schema.Array(
  Schema.Struct({
    a: Schema.optionalKey(Value),
    b: Schema.optionalKey(Value),
    c: Schema.optionalKey(Value),
  }),
).check(Schema.isBetweenLength(1, 4));

const Runs = Schema.Array(Batch).check(Schema.isBetweenLength(1, 4));

const isTimestampSpelling = Schema.is(TimestampSpelling);

type Key = (typeof KEYS)[number];

type StoredValue = string | number | boolean;

const toRecord = (generated: (typeof Batch.Type)[number]) =>
  new Map(
    KEYS.flatMap((key): Array<readonly [Key, StoredValue | null]> => {
      const value = generated[key];

      if (value === undefined) {
        return [];
      }

      return [
        [key, isTimestampSpelling(value) ? spellInstant(value.instant, value.spelling) : value],
      ];
    }),
  );

const familyOf = (key: string, columns: ReadonlyArray<ColumnSchema>) =>
  columns.flatMap(({ name }) => (name === key || name.startsWith(`${key}__v_`) ? [name] : []));

const nonNull = <A>(values: ReadonlyArray<A | null | undefined>) =>
  values.flatMap((value) => (value === null || value === undefined ? [] : [value]));

describe("schema evolution across runs", () => {
  it.effect.prop(
    "never removes or retypes a column, and every stored value reads back from its column or one variant",
    [Runs],
    ([batches]) =>
      Effect.gen(function* () {
        const destination = memory();
        const pipeline = createPipeline({ name: "evolve", destination });
        const loaded: Array<ReadonlyMap<Key, StoredValue | null>> = [];
        let previous: ReadonlyArray<ColumnSchema> = [];

        for (const batch of batches) {
          const records = batch.map(toRecord);

          yield* Effect.promise(() =>
            pipeline.run(
              defineResource({
                name: "things",
                load: () => records.map((record) => Object.fromEntries(record)),
              }),
            ),
          );
          loaded.push(...records);

          const columns = destination.tables().find(({ name }) => name === "things")?.columns ?? [];

          expect(columns.slice(0, previous.length)).toStrictEqual(previous);
          expect(
            destination
              .rows("things")
              .map((row) =>
                KEYS.map((key) => nonNull(familyOf(key, columns).map((name) => row[name]))),
              ),
          ).toStrictEqual(loaded.map((record) => KEYS.map((key) => nonNull([record.get(key)]))));

          previous = columns;
        }
      }),
    { arbitrary: { runs: 80 } },
  );
});
