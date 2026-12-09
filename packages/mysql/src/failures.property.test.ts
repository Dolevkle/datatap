import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { classifyMysqlError } from "./failures.ts";

const SqlstateClass = (prefix: string) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}[0-9A-Z]{3}$`)));

const UNKNOWN_CODE = "ER_NOT_CLASSIFIED_BY_CODE";

const failureWith = (details: { readonly code?: string; readonly sqlState?: string }) =>
  Object.assign(new Error("driver failure"), details);

const classified = (details: { readonly code?: string; readonly sqlState?: string }) => {
  const classification = classifyMysqlError(failureWith(details));

  return [classification?.kind, classification?.hint !== undefined] as const;
};

const TRANSIENT_CODES: ReadonlyArray<string> = [
  "ER_SERVER_SHUTDOWN",
  "ER_CONNECTION_KILLED",
  "ER_CLIENT_INTERACTION_TIMEOUT",
  "PROTOCOL_CONNECTION_LOST",
  "ER_CON_COUNT_ERROR",
  "ER_LOCK_WAIT_TIMEOUT",
  "ER_LOCK_DEADLOCK",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
];

const CREDENTIAL_CODES: ReadonlyArray<string> = [
  "ER_ACCESS_DENIED_ERROR",
  "ER_ACCESS_DENIED_NO_PASSWORD_ERROR",
  "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED",
];

const PRIVILEGE_CODES: ReadonlyArray<string> = [
  "ER_DBACCESS_DENIED_ERROR",
  "ER_TABLEACCESS_DENIED_ERROR",
  "ER_COLUMNACCESS_DENIED_ERROR",
  "ER_SPECIFIC_ACCESS_DENIED_ERROR",
];

const DATA_CODES: ReadonlyArray<string> = [
  "ER_TRUNCATED_WRONG_VALUE_FOR_FIELD",
  "ER_WARN_DATA_TRUNCATED",
  "ER_CHECK_CONSTRAINT_VIOLATED",
  "ER_NET_PACKET_TOO_LARGE",
];

describe("classifyMysqlError", () => {
  it.prop(
    "treats every connection exception (class 08) as transient",
    [SqlstateClass("08")],
    ([sqlState]) => {
      expect(classified({ code: UNKNOWN_CODE, sqlState })).toStrictEqual(["transient", true]);
    },
  );

  it.prop(
    "treats every transaction rollback (class 40) as transient",
    [SqlstateClass("40")],
    ([sqlState]) => {
      expect(classified({ code: UNKNOWN_CODE, sqlState })).toStrictEqual(["transient", true]);
    },
  );

  it.prop(
    "treats every invalid authorization (class 28) as auth",
    [SqlstateClass("28")],
    ([sqlState]) => {
      expect(classified({ code: UNKNOWN_CODE, sqlState })).toStrictEqual(["auth", true]);
    },
  );

  it.prop(
    "treats every data exception and integrity violation (classes 22 and 23) as data",
    [Schema.Union([SqlstateClass("22"), SqlstateClass("23")])],
    ([sqlState]) => {
      expect(classified({ code: UNKNOWN_CODE, sqlState })).toStrictEqual(["data", true]);
    },
  );

  it.prop(
    "treats shutdowns, killed and lost connections, exhausted connections, lock conflicts and network errors as transient",
    [Schema.Literals(TRANSIENT_CODES)],
    ([code]) => {
      expect(classified({ code })).toStrictEqual(["transient", true]);
    },
  );

  it.prop(
    "treats rejected credentials and an insecure key exchange as auth",
    [Schema.Literals(CREDENTIAL_CODES)],
    ([code]) => {
      expect(classified({ code })).toStrictEqual(["auth", true]);
    },
  );

  it.prop(
    "treats every missing privilege as auth with a hint about grants",
    [Schema.Literals(PRIVILEGE_CODES)],
    ([code]) => {
      expect(classifyMysqlError(failureWith({ code }))).toMatchObject({
        kind: "auth",
        hint: expect.stringContaining("privilege"),
      });
    },
  );

  it("tells the user how to allow the key exchange when the server needs a secure connection", () => {
    expect(
      classifyMysqlError(failureWith({ code: "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED" })),
    ).toMatchObject({
      kind: "auth",
      hint: expect.stringContaining("allowPublicKeyRetrieval=true"),
    });
  });

  it.prop(
    "treats rejected values and oversized packets as data",
    [Schema.Literals(DATA_CODES)],
    ([code]) => {
      expect(classified({ code })).toStrictEqual(["data", true]);
    },
  );

  it("tells the user to lower batchSize when a packet is too large", () => {
    expect(classifyMysqlError(failureWith({ code: "ER_NET_PACKET_TOO_LARGE" }))).toMatchObject({
      kind: "data",
      hint: expect.stringContaining("batchSize"),
    });
  });

  it.prop(
    "lets a known code decide before the SQLSTATE class",
    [
      Schema.Literals(CREDENTIAL_CODES),
      Schema.Union([SqlstateClass("08"), SqlstateClass("22"), SqlstateClass("40")]),
    ],
    ([code, sqlState]) => {
      expect(classified({ code, sqlState })).toStrictEqual(["auth", true]);
    },
  );

  it.prop(
    "leaves every other SQLSTATE class unclassified",
    [
      Schema.Union([
        SqlstateClass("(?:00|01|0A|21|25|2B|3D|42|HY|XA)"),
        Schema.Literals(["42000", "42S02", "42S22", "HY000", "HY001", "70100"]),
      ]),
    ],
    ([sqlState]) => {
      expect(classifyMysqlError(failureWith({ code: UNKNOWN_CODE, sqlState }))).toBeUndefined();
    },
  );

  it.prop(
    "leaves other Node error codes unclassified",
    [Schema.Literals(["ENOTFOUND", "EACCES", "ENOENT", "ECONNABORTED", "CERT_HAS_EXPIRED"])],
    ([code]) => {
      expect(classifyMysqlError(failureWith({ code }))).toBeUndefined();
    },
  );

  it.prop(
    "leaves values without a text code or SQLSTATE unclassified",
    [
      Schema.Union([
        Schema.Null,
        Schema.String,
        Schema.Finite,
        Schema.Struct({ code: Schema.Finite }),
        Schema.Struct({ code: Schema.Null }),
        Schema.Struct({ sqlState: Schema.Finite }),
        Schema.Struct({ message: Schema.String }),
      ]),
    ],
    ([value]) => {
      expect(classifyMysqlError(value)).toBeUndefined();
    },
  );
});
