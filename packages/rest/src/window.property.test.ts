import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { keyOf, spansOf } from "./window.ts";

const Scenario = Schema.Struct({
  start: Schema.Int.check(Schema.isBetween({ minimum: -1000, maximum: 1000 })),
  length: Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 500 })),
  stepMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 })),
});

describe("spansOf", () => {
  it.effect.prop(
    "covers [start, end) in order with no gap and no overlap, every span at most one step long",
    [Scenario],
    ([{ start, length, stepMs }]) =>
      Effect.sync(() => {
        const end = start + length;
        const spans = [...spansOf(start, end, stepMs)];

        expect(spans.length === 0 ? [] : [spans[0]?.start, spans.at(-1)?.end]).toStrictEqual(
          length > 0 ? [start, end] : [],
        );
        expect(
          spans.map((span, index) => span.start === (spans[index - 1]?.end ?? span.start)),
        ).toStrictEqual(spans.map(() => true));
        expect(
          spans.every((span) => span.end > span.start && span.end - span.start <= stepMs),
        ).toBe(true);
        expect(spans.slice(0, -1).every((span) => span.end - span.start === stepMs)).toBe(true);
      }),
    { arbitrary: { runs: 300 } },
  );

  it.effect.prop(
    "names each span by a distinct ISO start time",
    [Scenario],
    ([{ start, length, stepMs }]) =>
      Effect.sync(() => {
        const keys = [...spansOf(start, start + length, stepMs)].map(keyOf);

        expect(new Set(keys).size).toBe(keys.length);
        expect(keys.every((key) => new Date(key).toISOString() === key)).toBe(true);
      }),
  );
});
