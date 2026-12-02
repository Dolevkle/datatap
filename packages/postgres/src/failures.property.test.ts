import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { classifyPostgresError } from "./failures.ts";

const SqlstateClass = (prefix: string) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}[0-9A-Z]{3}$`)));

const failureWith = (code: string) => Object.assign(new Error("driver failure"), { code });

const classified = (code: string) => {
  const classification = classifyPostgresError(failureWith(code));

  return [classification?.kind, classification?.hint === undefined] as const;
};

const TRANSIENT_CODES: ReadonlyArray<string> = [
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "40001",
  "40P01",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
];

describe("classifyPostgresError", () => {
  it.prop(
    "treats every connection exception (class 08) as transient",
    [SqlstateClass("08")],
    ([code]) => {
      expect(classified(code)).toStrictEqual(["transient", false]);
    },
  );

  it.prop(
    "treats every invalid authorization (class 28) as auth",
    [SqlstateClass("28")],
    ([code]) => {
      expect(classified(code)).toStrictEqual(["auth", false]);
    },
  );

  it.prop(
    "treats every data exception and integrity violation (classes 22 and 23) as data",
    [Schema.Union([SqlstateClass("22"), SqlstateClass("23")])],
    ([code]) => {
      expect(classified(code)).toStrictEqual(["data", false]);
    },
  );

  it.prop(
    "treats shutdowns, exhausted connections, conflicts and network errors as transient",
    [Schema.Literals(TRANSIENT_CODES)],
    ([code]) => {
      expect(classified(code)).toStrictEqual(["transient", false]);
    },
  );

  it("treats insufficient privilege as auth with a hint about grants", () => {
    expect(classifyPostgresError(failureWith("42501"))).toMatchObject({
      kind: "auth",
      hint: expect.stringContaining("Grant"),
    });
  });

  it.prop(
    "leaves every other SQLSTATE class unclassified",
    [
      Schema.Union([
        SqlstateClass("(?:00|01|0A|21|25|2B|P0|XX)"),
        Schema.Literals(["42P01", "42703", "42601", "3D000", "57014", "53100", "55P03"]),
      ]),
    ],
    ([code]) => {
      expect(classifyPostgresError(failureWith(code))).toBeUndefined();
    },
  );

  it.prop(
    "leaves other Node error codes unclassified",
    [Schema.Literals(["ENOTFOUND", "EACCES", "ENOENT", "ECONNABORTED", "CERT_HAS_EXPIRED"])],
    ([code]) => {
      expect(classifyPostgresError(failureWith(code))).toBeUndefined();
    },
  );

  it.prop(
    "leaves values without a text code unclassified",
    [
      Schema.Union([
        Schema.Null,
        Schema.String,
        Schema.Finite,
        Schema.Struct({ code: Schema.Finite }),
        Schema.Struct({ code: Schema.Null }),
        Schema.Struct({ message: Schema.String }),
      ]),
    ],
    ([value]) => {
      expect(classifyPostgresError(value)).toBeUndefined();
    },
  );
});
