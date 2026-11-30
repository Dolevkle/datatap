import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { defineResource } from "../resource.ts";
import {
  CursorValue,
  Instant,
  NotACursorText,
  Spelling,
  WrittenInstant,
  cursorOf,
  intBetween,
  spellEpochMicros,
  spellInstant,
  writeInstant,
} from "../property.test-utils.ts";
import { cursorOrder, reversed } from "./cursor-order.test-utils.ts";
import { makeCursorTracker } from "./incremental.ts";

const events = defineResource({
  name: "events",
  primaryKey: "id",
  incremental: { field: "cursor" },
  load: () => [],
});

const FirstRunCursor = Schema.Union([WrittenInstant, NotACursorText]);

const isNotACursorText = Schema.is(NotACursorText);

const recordAt = (id: number, cursor: unknown) =>
  new Map<string, unknown>([
    ["id", id],
    ["cursor", cursor],
  ]);

describe("incremental cursor order", () => {
  it.prop("treats every cursor value as equal to itself", [CursorValue], ([value]) => {
    expect(cursorOrder(cursorOf(value), cursorOf(value))).toBe(0);
  });

  it.prop(
    "reverses the order when two cursor values swap places",
    [CursorValue, CursorValue],
    ([left, right]) => {
      expect(cursorOrder(cursorOf(right), cursorOf(left))).toBe(
        reversed(cursorOrder(cursorOf(left), cursorOf(right))),
      );
    },
  );

  it.prop(
    "puts two spellings of the same instant at the same cursor position",
    [Instant, Spelling, Spelling],
    ([instant, first, second]) => {
      expect(cursorOrder(spellInstant(instant, first), spellInstant(instant, second))).toBe(0);
    },
  );

  it.prop(
    "orders instants by time whether written zoned, zone-less, as a date or as a Date",
    [WrittenInstant, WrittenInstant],
    ([left, right]) => {
      const first = writeInstant(left);
      const second = writeInstant(right);

      expect({ first, second, order: cursorOrder(first.value, second.value) }).toStrictEqual({
        first,
        second,
        order: Math.sign(first.epochMicros - second.epochMicros),
      });
    },
    { arbitrary: { runs: 1000 } },
  );

  it.prop(
    "never hides a later instant behind a value that is not a number or a date",
    [
      Schema.Array(FirstRunCursor).check(Schema.isBetweenLength(1, 8)),
      intBetween(1, 172_800_000_000),
      Spelling,
    ],
    ([firstRun, laterByMicros, spelling]) => {
      const written = firstRun.map((cursor) =>
        isNotACursorText(cursor) ? { epochMicros: undefined, value: cursor } : writeInstant(cursor),
      );
      const latest = Math.max(
        0,
        ...written.flatMap(({ epochMicros }) => (epochMicros === undefined ? [] : [epochMicros])),
      );
      const first = makeCursorTracker(events, undefined);

      written.forEach(({ value }, id) => first?.admit(recordAt(id, value)));

      const later = spellEpochMicros(latest + laterByMicros, spelling);
      const second = makeCursorTracker(events, first?.state());

      expect({
        later,
        stored: first?.state()?.lastValue,
        admission: second?.admit(recordAt(-1, later)),
      }).toStrictEqual({
        later,
        stored: first?.state()?.lastValue,
        admission: { kind: "keep" },
      });
    },
    { arbitrary: { runs: 1000 } },
  );
});
