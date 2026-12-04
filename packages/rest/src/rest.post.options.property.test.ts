import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { rest } from "./rest.ts";

const API = "https://api.example.com";

class Payload {
  readonly id = 1;
}

const circular = {};

Reflect.set(circular, "self", circular);

const BAD_METHODS = ["PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "get", "post", ""] as const;

const BAD_NAMES = [
  "array",
  "null",
  "string",
  "number",
  "map",
  "date",
  "instance",
  "undefinedValue",
  "nan",
  "infinity",
  "bigint",
  "function",
  "circular",
  "nestedMap",
  "throwingGetter",
] as const;

const BAD_BODIES = {
  array: [1, 2],
  null: null,
  string: "text",
  number: 5,
  map: new Map([["a", 1]]),
  date: new Date(0),
  instance: new Payload(),
  undefinedValue: { a: undefined },
  nan: { a: Number.NaN },
  infinity: { a: Number.POSITIVE_INFINITY },
  bigint: { a: 1n },
  function: { a: () => 1 },
  circular,
  nestedMap: { a: new Map() },
  throwingGetter: {
    get a(): number {
      throw new Error("boom");
    },
  },
};

const GOOD_NAMES = ["empty", "flat", "nested"] as const;

const GOOD_BODIES = {
  empty: {},
  flat: { query: "open", size: 5, flag: true, none: null },
  nested: { filter: { and: [{ a: 1 }, { b: ["x"] }] } },
};

type BodyInput =
  | (typeof BAD_BODIES)[(typeof BAD_NAMES)[number]]
  | (typeof GOOD_BODIES)[(typeof GOOD_NAMES)[number]]
  | undefined;

const outcome = (method: string | undefined, body: BodyInput) => {
  try {
    rest({ baseUrl: API }).resource(
      "things",
      Object.fromEntries([
        ["method", method],
        ["body", body],
      ]),
    );

    return "accepted";
  } catch (error) {
    return error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`;
  }
};

describe("POST resource options", () => {
  it.prop(
    "reject a method other than GET and POST, naming it",
    [Schema.Literals(BAD_METHODS), Schema.Literals(GOOD_NAMES)],
    ([method, body]) => {
      expect(outcome(method, GOOD_BODIES[body])).toBe(
        `Resource "things" has method ${JSON.stringify(method)}, but only "GET" and "POST" are supported.`,
      );
    },
  );

  it.prop(
    "reject a body on a resource that is not a POST",
    [Schema.Union([Schema.Undefined, Schema.Literal("GET")]), Schema.Literals(GOOD_NAMES)],
    ([method, body]) => {
      expect(outcome(method, GOOD_BODIES[body])).toBe(
        'Resource "things" has a body but its method is not "POST".',
      );
    },
  );

  it.prop(
    "reject a POST body that is not a plain object of JSON values",
    [Schema.Literals(BAD_NAMES)],
    ([body]) => {
      expect(outcome("POST", BAD_BODIES[body])).toBe(
        'Resource "things" has a body that is not a plain object of JSON values.',
      );
    },
  );

  it.prop(
    "accept GET and POST resources with any JSON object body or none",
    [
      Schema.Union([Schema.Undefined, Schema.Literals(["GET", "POST"])]),
      Schema.Union([Schema.Undefined, Schema.Literals(GOOD_NAMES)]),
    ],
    ([method, body]) => {
      expect(
        outcome(method, method === "POST" && body !== undefined ? GOOD_BODIES[body] : undefined),
      ).toBe("accepted");
    },
  );
});
