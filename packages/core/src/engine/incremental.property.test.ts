import { describe, expect, it } from "@effect/vitest";

import {
  CursorValue,
  Instant,
  Spelling,
  WrittenInstant,
  cursorOf,
  spellInstant,
  writeInstant,
} from "../property.test-utils.ts";
import { cursorOrder, reversed } from "./cursor-order.test-utils.ts";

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
});
