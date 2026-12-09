import { resource as coreResource } from "@datatap/core";
import { rest } from "@datatap/rest";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { Word } from "./connection.test-utils.ts";
import { API, ISSUES_QUERY } from "./graphql.test-utils.ts";
import { graphql } from "./index.ts";

const api = graphql({ url: API });

const issues = api.resource("issues", { query: ISSUES_QUERY });

const childWith = (...fields: ReadonlyArray<ReadonlyArray<unknown>>) =>
  api.resource("comments", Object.fromEntries([["query", "query ($n: Int!) { x }"], ...fields]));

const Name = Schema.String.check(Schema.isPattern(/^[a-z]{2,4}$/));

describe("graphql().resource() with a parent", () => {
  it.prop(
    "throws a TypeError for parentVariables without a parent",
    [Name, Word],
    ([name, field]) => {
      expect(() => childWith(["parentVariables", { [name]: field }])).toThrow(TypeError);
      expect(() => childWith(["parentVariables", { [name]: field }])).toThrow(
        /parentVariables but no parent/,
      );
    },
  );

  it.prop("throws a TypeError for include without a parent", [Word], ([field]) => {
    expect(() => childWith(["include", [field]])).toThrow(TypeError);
    expect(() => childWith(["include", [field]])).toThrow(
      /includes parent fields but has no parent/,
    );
  });

  it.prop(
    "throws a TypeError for a parent without parentVariables, or with none, naming the parent",
    [Schema.Literals(["missing", "empty"])],
    ([defect]) => {
      const fields = [["parent", issues], ...(defect === "empty" ? [["parentVariables", {}]] : [])];

      expect(() => childWith(...fields)).toThrow(TypeError);
      expect(() => childWith(...fields)).toThrow(
        /the parent "issues" but no parentVariables, so every parent record would send the same request/,
      );
    },
  );

  it.prop(
    "throws a TypeError for a parent that graphql().resource() did not create",
    [Schema.Literals(["rest", "core", "plain"])],
    ([origin]) => {
      const parent =
        origin === "rest"
          ? rest({ baseUrl: API }).resource("issues")
          : origin === "core"
            ? coreResource("issues", { load: () => [] })
            : { name: "issues" };

      expect(() => childWith(["parent", parent], ["parentVariables", { n: "number" }])).toThrow(
        TypeError,
      );
      expect(() => childWith(["parent", parent], ["parentVariables", { n: "number" }])).toThrow(
        /parent that graphql\(\)\.resource\(\) did not create/,
      );
    },
  );

  it.prop(
    "throws a TypeError for a variable that is after, the cursor variable or a static variable, naming it",
    [Name, Schema.Literals(["after", "cursor", "static"])],
    ([name, reserved]) => {
      const variable = reserved === "after" ? "after" : name;
      const fields = [
        ["parent", issues],
        ["parentVariables", { [variable]: "number" }],
        ...(reserved === "cursor" ? [["cursor", { field: "id", variable: name }]] : []),
        ...(reserved === "static" ? [["variables", { [name]: 1 }]] : []),
      ];

      expect(() => childWith(...fields)).toThrow(TypeError);
      expect(() => childWith(...fields)).toThrow(
        new RegExp(`parentVariables must not name "${variable}"`),
      );
    },
  );

  it.prop(
    "accepts any other variable name, a parent from another graphql() client and a grandparent chain",
    [Name, Name],
    ([name, other]) => {
      const parent = graphql({ url: API }).resource("issues", { query: ISSUES_QUERY });
      const child = childWith(
        ["parent", parent],
        ["parentVariables", { [`v_${name}`]: "number" }],
        ["variables", { [`s_${name}`]: 1 }],
        ["cursor", { field: "id", variable: `c_${other}` }],
        ["include", ["number"]],
      );

      expect(
        childWith(["parent", child], ["parentVariables", { [`g_${other}`]: "id" }]),
      ).toMatchObject({
        name: "comments",
      });
    },
  );
});
