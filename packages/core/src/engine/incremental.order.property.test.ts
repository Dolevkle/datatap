import { describe, expect, it } from "@effect/vitest";

import type { IncrementalValue } from "../resource.ts";
import { CursorString, cursorOf } from "../property.test-utils.ts";
import { cursorOrder } from "./cursor-order.test-utils.ts";

const isAtMost = (order: ReturnType<typeof cursorOrder>) => order === -1 || order === 0;

const orderings = (values: readonly [IncrementalValue, IncrementalValue, IncrementalValue]) => {
  const [a, b, c] = values;

  return [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ] as const;
};

describe("incremental cursor order across kinds of value", () => {
  it.prop(
    "is transitive: a cursor at most b, and b at most c, puts a at most c",
    [CursorString, CursorString, CursorString],
    ([a, b, c]) => {
      const broken = orderings([cursorOf(a), cursorOf(b), cursorOf(c)]).flatMap(
        ([first, second, third]) => {
          const firstToSecond = cursorOrder(first, second);
          const secondToThird = cursorOrder(second, third);

          if (!isAtMost(firstToSecond) || !isAtMost(secondToThird)) {
            return [];
          }

          const expected = firstToSecond === 0 && secondToThird === 0 ? 0 : -1;
          const actual = cursorOrder(first, third);

          return actual === expected ? [] : [{ first, second, third, expected, actual }];
        },
      );

      expect(broken).toStrictEqual([]);
    },
    { arbitrary: { runs: 2000 } },
  );
});
