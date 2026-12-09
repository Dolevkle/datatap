import type { JsonObject, JsonValue } from "@datatap/rest";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { Word } from "./connection.test-utils.ts";
import { graphqlFailureOf } from "./failure.ts";

const Code = Schema.Literals([
  "THROTTLED",
  "RATELIMITED",
  "RATE_LIMITED",
  "INTERNAL_SERVER_ERROR",
  "ACCESS_DENIED",
  "BAD_USER_INPUT",
  "throttled",
  "NOT_FOUND",
]);

const Placement = Schema.Literals(["extensions", "type", "none"]);

const ErrorSpec = Schema.Struct({ message: Word, code: Code, placement: Placement });

type ErrorSpec = typeof ErrorSpec.Type;

const Errors = Schema.Array(ErrorSpec).check(Schema.isMinLength(1), Schema.isMaxLength(4));

const Header = Schema.Literals(["none", "retry-after", "exhausted", "remaining"]);

const headersOf = (header: typeof Header.Type) =>
  new Headers(
    header === "retry-after"
      ? { "retry-after": "3" }
      : header === "exhausted"
        ? { "x-ratelimit-remaining": "0" }
        : header === "remaining"
          ? { "x-ratelimit-remaining": "4" }
          : {},
  );

const errorOf = ({ message, code, placement }: ErrorSpec): JsonObject =>
  placement === "extensions"
    ? { message, extensions: { code } }
    : placement === "type"
      ? { message, type: code }
      : { message };

const codesOf = (errors: ReadonlyArray<ErrorSpec>) =>
  errors.flatMap(({ code, placement }) => (placement === "none" ? [] : [code]));

const RATE_LIMIT = new Set(["THROTTLED", "RATELIMITED", "RATE_LIMITED"]);

const expectedKind = (errors: ReadonlyArray<ErrorSpec>, header: typeof Header.Type) => {
  const codes = codesOf(errors);

  if (header === "retry-after" || header === "exhausted" || codes.some((c) => RATE_LIMIT.has(c))) {
    return "rate-limit";
  }

  if (codes.includes("INTERNAL_SERVER_ERROR")) {
    return "transient";
  }

  return codes.includes("ACCESS_DENIED") ? "auth" : "data";
};

const HINT_WORDS = {
  "rate-limit": "requestsPerSecond",
  transient: undefined,
  auth: "auth option of graphql()",
  data: "query and its variables",
} as const;

describe("graphqlFailureOf", () => {
  it.prop(
    "fails by the first matching row of the table, with data next to the errors or without it",
    [Errors, Header, Schema.Boolean],
    ([errors, header, withData]) => {
      const body: JsonValue = withData
        ? { data: { issues: { nodes: [{ id: 1 }] } }, errors: errors.map(errorOf) }
        : { errors: errors.map(errorOf) };
      const failure = graphqlFailureOf(headersOf(header), body);
      const kind = expectedKind(errors, header);
      const word = HINT_WORDS[kind];

      expect(failure?.kind).toBe(kind);
      expect(failure?.hint === undefined ? undefined : failure.hint.includes(word ?? "")).toBe(
        word === undefined ? undefined : true,
      );
    },
    { arbitrary: { runs: 200 } },
  );

  it.prop(
    "lists every error's message in order, with its code when it has one",
    [Errors],
    ([errors]) => {
      const failure = graphqlFailureOf(new Headers(), { errors: errors.map(errorOf) });

      expect(failure?.message).toBe(
        errors
          .map(({ message, code, placement }) =>
            placement === "none" ? message : `${code}: ${message}`,
          )
          .join("; "),
      );
    },
  );

  it.prop(
    "does not fail a body that is not an object or has no non-empty errors list",
    [
      Schema.Literals([
        "array",
        "text",
        "number",
        "null",
        "no-errors",
        "null-errors",
        "empty-errors",
        "object-errors",
        "text-errors",
      ]),
      Header,
    ],
    ([shape, header]) => {
      const bodies: Record<typeof shape, JsonValue> = {
        array: [{ message: "x" }],
        text: "errors",
        number: 1,
        null: null,
        "no-errors": { data: { issues: [] } },
        "null-errors": { data: null, errors: null },
        "empty-errors": { data: { issues: [] }, errors: [] },
        "object-errors": { errors: { message: "x" } },
        "text-errors": { errors: "THROTTLED" },
      };

      expect(graphqlFailureOf(headersOf(header), bodies[shape])).toBeUndefined();
    },
  );

  it.prop(
    "still fails, as data, on errors that are not objects or have no message or code text",
    [Schema.Literals(["scalar", "null", "empty-object", "numeric-code", "numeric-extension-code"])],
    ([shape]) => {
      const error: JsonValue =
        shape === "scalar"
          ? "THROTTLED"
          : shape === "null"
            ? null
            : shape === "empty-object"
              ? {}
              : shape === "numeric-code"
                ? { message: "x", type: 429 }
                : { message: "x", extensions: { code: 429 } };
      const failure = graphqlFailureOf(new Headers(), { errors: [error] });

      expect(failure?.kind).toBe("data");
      expect(failure?.message).not.toBe("");
    },
  );
});
