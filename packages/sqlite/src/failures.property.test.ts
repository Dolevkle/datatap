import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { classifySqliteError } from "./failures.ts";

const failureWith = (errcode: unknown) => Object.assign(new Error("driver failure"), { errcode });

const BY_PRIMARY_CODE = [
  [5, "transient"],
  [6, "transient"],
  [8, "auth"],
  [18, "data"],
  [19, "data"],
  [20, "data"],
  [25, "data"],
] as const;

const Primary = Schema.Literals(BY_PRIMARY_CODE.map(([code]) => code));

const Unclassified = Schema.Literals([
  1, 2, 3, 4, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 21, 23, 26,
]);

const Higher = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));

describe("classifySqliteError", () => {
  it.prop(
    "classifies by the primary result code, whatever the extended code adds",
    [Primary, Higher],
    ([primary, higher]) => {
      const expected = BY_PRIMARY_CODE.find(([code]) => code === primary)?.[1];

      expect(classifySqliteError(failureWith(higher * 256 + primary))?.kind).toBe(expected);
    },
  );

  it.prop(
    "gives the same answer for an extended code as for its primary code",
    [Schema.Union([Primary, Unclassified]), Higher],
    ([primary, higher]) => {
      expect(classifySqliteError(failureWith(higher * 256 + primary))).toStrictEqual(
        classifySqliteError(failureWith(primary)),
      );
    },
  );

  it.prop("names busyTimeoutMs in the hint of a busy database", [Higher], ([higher]) => {
    expect(classifySqliteError(failureWith(higher * 256 + 5))?.hint).toContain("busyTimeoutMs");
  });

  it.prop(
    "leaves every other primary result code unclassified",
    [Unclassified, Higher],
    ([primary, higher]) => {
      expect(classifySqliteError(failureWith(higher * 256 + primary))).toBeUndefined();
    },
  );

  it.prop(
    "leaves values without a numeric errcode unclassified",
    [
      Schema.Union([
        Schema.Null,
        Schema.String,
        Schema.Finite,
        Schema.Struct({ errcode: Schema.String }),
        Schema.Struct({ errcode: Schema.Null }),
        Schema.Struct({ code: Schema.Finite }),
      ]),
    ],
    ([value]) => {
      expect(classifySqliteError(value)).toBeUndefined();
    },
  );
});
