import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";

import type { KeyValue } from "./plan.ts";
import { decodePosition, encodePosition } from "./position.ts";
import { positionValueOf } from "./position.test-utils.ts";

const Key = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.BigInt,
  Schema.Literals([2n ** 53n + 1n, -(2n ** 63n), 2n ** 63n - 1n]),
]);

const Keys = Schema.Array(Key).check(Schema.isMinLength(1), Schema.isMaxLength(5));

const withoutNegativeZero = (key: ReadonlyArray<KeyValue>) =>
  key.map((value) => (value === 0 ? 0 : value));

const stored = (key: ReadonlyArray<KeyValue>) => positionValueOf(encodePosition(key)) ?? "";

const decoded = (text: string, arity: number) => Effect.runSyncExit(decodePosition(text, arity));

describe("a position", () => {
  it.prop("decodes to the key it was encoded from, bigints and all", [Keys], ([key]) => {
    expect(decoded(stored(key), key.length)).toStrictEqual(Exit.succeed(withoutNegativeZero(key)));
  });

  it.prop("is versioned JSON holding the key as `after`", [Keys], ([key]) => {
    expect(JSON.parse(stored(key))).toStrictEqual({ version: 1, after: expect.any(Array) });
  });

  it.prop(
    "is refused when it holds a different number of key values than the order key has",
    [Keys, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))],
    ([key, arity]) => {
      expect(decoded(stored(key), arity)).toStrictEqual(
        arity === key.length
          ? Exit.succeed(withoutNegativeZero(key))
          : Exit.fail(`it holds ${key.length} key values but the order key has ${arity} columns`),
      );
    },
  );

  it.prop(
    "is refused when it is not a position that datatap wrote",
    [
      Schema.Literals([
        "",
        "not json",
        "null",
        "[]",
        "{}",
        '{"version":1}',
        '{"version":2,"after":[1]}',
        '{"version":1,"after":[null]}',
        '{"version":1,"after":[{"bigint":"1.5"}]}',
        '{"version":1,"after":[{"bigint":1}]}',
        '{"version":1,"after":[{"other":"1"}]}',
        '{"version":1,"after":[[1]]}',
      ]),
    ],
    ([text]) => {
      expect(decoded(text, 1)).toStrictEqual(Exit.fail("it is not a position that datatap wrote"));
    },
  );
});
