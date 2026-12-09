import type { JsonObject, JsonValue } from "@datatap/rest";
import { isJsonObject, signalsRateLimit } from "@datatap/rest/internal";
import type { BodyFailure, BodyFailureOf } from "@datatap/rest/internal";
import { Predicate } from "effect";

type Failure = Omit<BodyFailure, "message">;

const RATE_LIMIT_CODES: ReadonlySet<string> = new Set(["THROTTLED", "RATELIMITED", "RATE_LIMITED"]);

const GRAPHQL_FAILURES: ReadonlyArray<
  readonly [matches: (codes: ReadonlyArray<string>, headers: Headers) => boolean, failure: Failure]
> = [
  [
    (codes, headers) =>
      codes.some((code) => RATE_LIMIT_CODES.has(code)) || signalsRateLimit(headers),
    {
      kind: "rate-limit",
      hint: "Lower requestsPerSecond, raise retry.maxRetries, or run less often.",
    },
  ],
  [(codes) => codes.includes("INTERNAL_SERVER_ERROR"), { kind: "transient", hint: undefined }],
  [
    (codes) => codes.includes("ACCESS_DENIED"),
    { kind: "auth", hint: "Check the credentials in the auth option of graphql()." },
  ],
];

const NO_FIELDS: JsonObject = {};

const DATA_FAILURE: Failure = { kind: "data", hint: "Check the query and its variables." };

const describeError = (error: JsonValue) => {
  const { extensions, type, message } = isJsonObject(error) ? error : NO_FIELDS;
  const extensionCode = isJsonObject(extensions) ? extensions["code"] : undefined;
  const codes = [extensionCode, type].filter(Predicate.isString);
  const text = Predicate.isString(message) ? message : "an error without a message";

  return { codes, text: codes[0] === undefined ? text : `${codes[0]}: ${text}` };
};

export const graphqlFailureOf: BodyFailureOf = (headers, body) => {
  const errors = isJsonObject(body) ? body["errors"] : undefined;

  if (!Array.isArray(errors) || errors.length === 0) {
    return undefined;
  }

  const described = errors.map(describeError);
  const codes = described.flatMap((error) => error.codes);
  const failure =
    GRAPHQL_FAILURES.find(([matches]) => matches(codes, headers))?.[1] ?? DATA_FAILURE;

  return { ...failure, message: described.map((error) => error.text).join("; ") };
};
