import { resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import type { JsonObject } from "./json.ts";
import { rest } from "./rest.ts";
import type { RestOptions, RestResource } from "./types.ts";

const API = "https://api.example.com";

const Field = Schema.String.check(Schema.isPattern(/^[a-z]{1,5}(\.[a-z]{1,5})?$/));

const Literal = Schema.String.check(Schema.isPattern(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}$/));

const Numeric = Schema.Union([
  Schema.Finite,
  Schema.Int,
  Schema.Literals(["NaN", "Infinity", "-Infinity"]),
]);

interface ChildOptions {
  readonly path: string;
  readonly parent?: RestResource<string, JsonObject> | undefined;
  readonly include?: ReadonlyArray<string> | undefined;
}

const child = (options: ChildOptions) => () => rest({ baseUrl: API }).resource("child", options);

const thrown = (build: () => void) => {
  try {
    build();

    return "accepted";
  } catch (error) {
    return error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`;
  }
};

const positive = (value: number) => Number.isFinite(value) && value > 0;

const nonNegative = (value: number) => Number.isFinite(value) && value >= 0;

const numericOptions = {
  requestsPerSecond: {
    options: (value: number): RestOptions => ({ baseUrl: API, requestsPerSecond: value }),
    valid: positive,
  },
  concurrency: {
    options: (value: number): RestOptions => ({ baseUrl: API, concurrency: value }),
    valid: (value: number) => Number.isSafeInteger(value) && value > 0,
  },
  "retry.maxRetries": {
    options: (value: number): RestOptions => ({ baseUrl: API, retry: { maxRetries: value } }),
    valid: (value: number) => Number.isSafeInteger(value) && value >= 0,
  },
  "retry.baseDelayMs": {
    options: (value: number): RestOptions => ({ baseUrl: API, retry: { baseDelayMs: value } }),
    valid: nonNegative,
  },
  "retry.maxDelayMs": {
    options: (value: number): RestOptions => ({ baseUrl: API, retry: { maxDelayMs: value } }),
    valid: nonNegative,
  },
};

const NumericOption = Schema.Literals([
  "requestsPerSecond",
  "concurrency",
  "retry.maxRetries",
  "retry.baseDelayMs",
  "retry.maxDelayMs",
]);

const BaseUrl = Schema.Struct({
  scheme: Schema.Literals(["https://", "http://", "ftp://", "file://", "ws://"]),
  userinfo: Schema.Literals(["", "user@", "user:secret@", ":secret@"]),
});

describe("rest options", () => {
  it.prop(
    "accept a baseUrl exactly when fetch can send requests to it, and repeat a password only from a URL that does not parse",
    [BaseUrl],
    ([{ scheme, userinfo }]) => {
      const baseUrl = `${scheme}${userinfo}api.example.com/v1`;
      const outcome = thrown(() => rest({ baseUrl }));

      expect({
        accepted: outcome === "accepted",
        repeatsPassword: outcome.includes("secret"),
      }).toStrictEqual({
        accepted: (scheme === "https://" || scheme === "http://") && userinfo === "",
        repeatsPassword: !URL.canParse(baseUrl) && userinfo.includes("secret"),
      });
    },
  );

  it.prop(
    "accept a numeric option exactly when it is in range, and name the option otherwise",
    [NumericOption, Numeric],
    ([name, generated]) => {
      const { options, valid } = numericOptions[name];
      const value = typeof generated === "string" ? Number(generated) : generated;

      expect(thrown(() => rest(options(value))).split(" must be")[0]).toBe(
        valid(value) ? "accepted" : name,
      );
    },
    { arbitrary: { runs: 300 } },
  );
});

describe("rest resource parents", () => {
  it.prop(
    "reject a placeholder in a resource with no parent",
    [Literal, Field, Literal],
    ([before, field, after]) => {
      expect(thrown(child({ path: `${before}/{${field}}/${after}` }))).toContain(`{${field}}`);
    },
    { arbitrary: { runs: 100 } },
  );

  it.prop(
    "reject a parent whose child path has no placeholder",
    [Literal],
    ([path]) => {
      const parent = rest({ baseUrl: API }).resource("parent");

      expect(thrown(child({ path, parent }))).toContain("no {field} placeholder");
    },
    { arbitrary: { runs: 100 } },
  );

  it.prop(
    "reject included parent fields without a parent",
    [Literal, Field],
    ([path, field]) => {
      expect(thrown(child({ path, include: [field] }))).toContain(
        "includes parent fields but has no parent",
      );
    },
    { arbitrary: { runs: 50 } },
  );

  it.prop(
    "reject a parent that rest() did not create",
    [Literal, Field],
    ([path, field]) => {
      const parent = resource("plain", { load: () => [] });

      expect(thrown(child({ path: `${path}/{${field}}`, parent }))).toContain(
        "rest().resource() did not create",
      );
    },
    { arbitrary: { runs: 50 } },
  );
});
