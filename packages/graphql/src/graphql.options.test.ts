import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { Word } from "./connection.test-utils.ts";
import { graphql } from "./index.ts";
import { API, ISSUES_QUERY } from "./graphql.test-utils.ts";

const resourceWith = (...fields: ReadonlyArray<ReadonlyArray<unknown>>) =>
  graphql({ url: API }).resource(
    "issues",
    Object.fromEntries([["query", ISSUES_QUERY], ...fields]),
  );

const BAD_QUERY_NAMES = ["empty", "number", "null", "missing", "list", "object"] as const;

const BAD_QUERIES = {
  empty: "",
  number: 5,
  null: null,
  missing: undefined,
  list: ["query"],
  object: { text: "query" },
};

const BAD_VARIABLE_NAMES = [
  "text",
  "number",
  "null",
  "boolean",
  "list",
  "date",
  "function",
  "bigint",
  "undefined",
] as const;

const BAD_VARIABLES = {
  text: "text",
  number: 5,
  null: null,
  boolean: true,
  list: ["a"],
  date: { when: new Date(0) },
  function: { nested: { fn: () => 1 } },
  bigint: { big: 1n },
  undefined: { missing: undefined },
};

describe("graphql().resource()", () => {
  it.prop(
    "throws a TypeError for a query that is empty or not text",
    [Schema.Literals(BAD_QUERY_NAMES)],
    ([which]) => {
      const query = BAD_QUERIES[which];

      expect(() => resourceWith(["query", query])).toThrow(TypeError);
      expect(() => resourceWith(["query", query])).toThrow(/query must be a non-empty string/);
    },
  );

  it.prop(
    "throws a TypeError for variables that are not a plain object of JSON values",
    [Schema.Literals(BAD_VARIABLE_NAMES)],
    ([which]) => {
      const variables = BAD_VARIABLES[which];

      expect(() => resourceWith(["variables", variables])).toThrow(TypeError);
      expect(() => resourceWith(["variables", variables])).toThrow(/variables/);
    },
  );

  it("throws a TypeError for an empty dataPath", () => {
    expect(() => resourceWith(["dataPath", ""])).toThrow(/dataPath must be a non-empty string/);
  });

  it.prop(
    "throws a TypeError for a cursor variable that is empty or is after",
    [Schema.Literals(["", "after"])],
    ([variable]) => {
      expect(() => resourceWith(["cursor", { field: "updatedAt", variable }])).toThrow(TypeError);
      expect(() => resourceWith(["cursor", { field: "updatedAt", variable }])).toThrow(
        /cursor\.variable/,
      );
    },
  );

  it("throws a TypeError for a merge without a primaryKey", () => {
    expect(() => resourceWith(["write", "merge"])).toThrow(/primaryKey/);
  });

  it.prop(
    "accepts variables of JSON values, an after variable, and any other cursor variable",
    [
      Word,
      Schema.Array(Schema.Tuple([Word, Schema.Union([Schema.String, Schema.Int, Schema.Null])])),
    ],
    ([variable, entries]) => {
      const variables = Object.fromEntries([...entries, ["after", "start"]]);

      expect(
        resourceWith(
          ["variables", variables],
          ["dataPath", "a.b"],
          ["cursor", { field: "updatedAt", variable }],
        ),
      ).toMatchObject({ name: "issues", table: "issues" });
    },
  );
});

describe("graphql()", () => {
  it.prop(
    "throws a TypeError for a url that is not an http or https URL, naming the url option",
    [
      Schema.Literals([
        "",
        "not a url",
        "ftp://api.example.com/graphql",
        "https://user:pw@api.example.com/graphql",
      ]),
    ],
    ([url]) => {
      expect(() => graphql({ url })).toThrow(TypeError);
      expect(() => graphql({ url })).toThrow(/^url /);
    },
  );

  it.prop(
    "throws a TypeError for a requestsPerSecond that is not positive and a negative retry count",
    [Schema.Literals(["rps-zero", "rps-nan", "retries"])],
    ([defect]) => {
      expect(() =>
        graphql({
          url: API,
          requestsPerSecond: defect === "rps-zero" ? 0 : defect === "rps-nan" ? Number.NaN : 1,
          retry: { maxRetries: defect === "retries" ? -1 : 0 },
        }),
      ).toThrow(TypeError);
    },
  );
});
