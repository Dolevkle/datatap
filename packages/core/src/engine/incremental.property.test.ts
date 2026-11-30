import { describe, expect, it } from "@effect/vitest";

import { CursorValue, Instant, Spelling, cursorOf, spellInstant } from "../property.test-utils.ts";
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
});
