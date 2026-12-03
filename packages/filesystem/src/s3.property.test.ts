import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { classifyS3Error } from "./s3.ts";

const s3Failure = (name: string, httpStatusCode: number) =>
  Object.assign(new Error("s3 failure"), { name, $metadata: { httpStatusCode } });

const BY_NAME = [
  ["AccessDenied", "auth"],
  ["InvalidAccessKeyId", "auth"],
  ["SignatureDoesNotMatch", "auth"],
  ["ExpiredToken", "auth"],
  ["CredentialsProviderError", "auth"],
  ["SlowDown", "rate-limit"],
  ["ThrottlingException", "rate-limit"],
  ["TimeoutError", "transient"],
  ["RequestTimeout", "transient"],
  ["InternalError", "transient"],
  ["NoSuchBucket", "data"],
] as const;

const Named = Schema.Literals(BY_NAME.map(([name]) => name));
const Unnamed = Schema.Literals(["NoSuchKey", "InvalidRequest", "EntityTooSmall", "Error"]);
const Status = Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 }));

describe("classifyS3Error", () => {
  it.prop(
    "classifies a known error name whatever the status",
    [Named, Status],
    ([name, status]) => {
      expect(classifyS3Error(s3Failure(name, status))?.kind).toBe(
        BY_NAME.find(([known]) => known === name)?.[1],
      );
    },
  );

  it.prop(
    "treats any other server error as transient and leaves client errors unclassified",
    [Unnamed, Status],
    ([name, status]) => {
      expect(classifyS3Error(s3Failure(name, status))?.kind).toBe(
        status >= 500 ? "transient" : undefined,
      );
    },
  );

  it.prop(
    "treats a network failure as transient",
    [Schema.Literals(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"])],
    ([code]) => {
      expect(classifyS3Error(Object.assign(new Error(`connect ${code}`), { code }))?.kind).toBe(
        "transient",
      );
    },
  );

  it.each([
    [500, "transient"],
    [499, undefined],
  ])("classifies an unknown error with status %i as %s", (status, kind) => {
    expect(classifyS3Error(s3Failure("Unknown", status))?.kind).toBe(kind);
  });

  it.each([null, "boom", { name: 5, $metadata: null }, { code: "ERR_INVALID_ARG_TYPE" }])(
    "leaves %o unclassified",
    (error) => {
      expect(classifyS3Error(error)).toBeUndefined();
    },
  );
});
