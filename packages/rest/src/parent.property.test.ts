import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import type { JsonObject, JsonValue } from "./json.ts";
import { fillPath, includeParent } from "./parent.ts";

const BASE = "https://api.example.com/v1/";

const CodeUnits = Schema.Array(
  Schema.Union([
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xff_ff })),
    Schema.Literals([0x2e, 0x2f, 0x3f, 0x23, 0x25, 0x20, 0x5c, 0x7b, 0x7d, 0x41]),
  ]),
).check(Schema.isMaxLength(8));

const DotLike = Schema.Literals([".", "..", "%2e", "%2E%2e", "...", ".a", ""]);

const UnsafeInteger = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThan(Number.MAX_SAFE_INTEGER)),
  Schema.Finite.check(Schema.isLessThan(Number.MIN_SAFE_INTEGER)),
]);

const Scalar = Schema.Union([CodeUnits, DotLike, Schema.Finite, UnsafeInteger, Schema.Boolean]);

const Field = Schema.String.check(Schema.isPattern(/^[a-z]{1,5}(\.[a-z]{1,5}){0,2}$/));

const Unusable = Schema.Literals(["missing", "null", "object", "array"]);

const valueOf = (scalar: typeof Scalar.Type) =>
  typeof scalar === "object" ? String.fromCharCode(...scalar) : scalar;

const nest = (field: string, value: JsonValue): JsonObject => {
  const [head = "", ...rest] = field.split(".");

  return { [head]: rest.length === 0 ? value : nest(rest.join("."), value) };
};

const isUsable = (value: string | number | boolean) => {
  if (typeof value === "string") {
    return value !== "" && value !== "." && value !== ".." && value.isWellFormed();
  }

  return typeof value === "boolean" || Number.isSafeInteger(value) || !Number.isInteger(value);
};

const decoded = (path: string) => {
  const url = new URL(path, BASE);

  return {
    segments: url.pathname
      .split("/")
      .slice(1)
      .map((segment, index) => (index === 0 ? segment : decodeURIComponent(segment))),
    search: url.search,
    hash: url.hash,
  };
};

describe("fillPath", () => {
  it.prop(
    "puts any scalar into exactly one non-empty path segment, or refuses it, with no extra segment, query or fragment",
    [Scalar, Field],
    ([scalar, field]) => {
      const value = valueOf(scalar);
      const filled = fillPath(`items/{${field}}/comments`, nest(field, value));

      expect(filled.kind === "invalid" ? "invalid" : decoded(filled.path)).toStrictEqual(
        isUsable(value)
          ? { segments: ["v1", "items", String(value), "comments"], search: "", hash: "" }
          : "invalid",
      );
    },
    { arbitrary: { runs: 500 } },
  );

  it.prop(
    "fails and names the placeholder when the parent value is missing, null, an object or an array",
    [Unusable, Field],
    ([unusable, field]) => {
      const records = {
        missing: {},
        null: nest(field, null),
        object: nest(field, { id: 1 }),
        array: nest(field, [1]),
      };
      const words = { missing: "missing", null: "null", object: "an object", array: "an array" };
      const filled = fillPath(`x/{${field}}`, records[unusable]);

      expect(filled).toStrictEqual({
        kind: "invalid",
        message: expect.stringContaining(`{${field}} is ${words[unusable]} in the parent record`),
      });
    },
    { arbitrary: { runs: 200 } },
  );

  it.prop(
    "says an integer beyond the safe range lost precision and suggests a string field",
    [UnsafeInteger, Field],
    ([value, field]) => {
      const filled = fillPath(`x/{${field}}`, nest(field, value));
      const message = filled.kind === "invalid" ? filled.message : `filled ${filled.path}`;

      expect(message).toContain(`{${field}} is ${String(value)}, `);
      expect(message).toMatch(/lost precision.*string field/);
    },
    { arbitrary: { runs: 100 } },
  );

  it.prop(
    "reads every placeholder of a path from the parent record",
    [Scalar, Scalar],
    ([firstScalar, secondScalar]) => {
      const first = valueOf(firstScalar);
      const second = valueOf(secondScalar);
      const filled = fillPath("a/{one}/b/{two.deep}", { one: first, two: { deep: second } });

      expect(filled.kind === "invalid" ? "invalid" : decoded(filled.path)).toStrictEqual(
        [first, second].every(isUsable)
          ? { segments: ["v1", "a", String(first), "b", String(second)], search: "", hash: "" }
          : "invalid",
      );
    },
    { arbitrary: { runs: 300 } },
  );
});

describe("includeParent", () => {
  const Included = Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^[a-z]{1,6}$/)),
    fields: Schema.Array(Field).check(Schema.isBetweenLength(1, 4)),
    value: Schema.Json,
    present: Schema.Boolean,
  });

  it.prop(
    "sets one key per field, named after the parent, and nulls a field the parent lacks",
    [Included],
    ([{ name, fields, value, present }]) => {
      const first = fields[0] ?? "";
      const included = includeParent({ own: 1 }, name, fields, present ? nest(first, value) : {});

      const entries = new Map(included.kind === "conflict" ? [] : Object.entries(included.record));

      expect({
        kind: included.kind,
        keys: new Set(entries.keys()),
        own: entries.get("own"),
        first: entries.get(`_${name}_${first}`),
      }).toStrictEqual({
        kind: "record",
        keys: new Set(["own", ...fields.map((field) => `_${name}_${field}`)]),
        own: 1,
        first: present ? value : null,
      });
    },
    { arbitrary: { runs: 200 } },
  );

  it.prop(
    "refuses to overwrite a key the child record already has",
    [Included],
    ([{ name, fields }]) => {
      const taken = `_${name}_${fields.at(-1) ?? ""}`;

      expect(includeParent({ [taken]: "mine" }, name, fields, {})).toStrictEqual({
        kind: "conflict",
        key: taken,
      });
    },
    { arbitrary: { runs: 100 } },
  );
});
