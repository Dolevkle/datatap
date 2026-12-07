import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { classifyClickhouseError } from "./failures.ts";

const CODES = [
  ["ECONNREFUSED", "transient"],
  ["ECONNRESET", "transient"],
  ["ETIMEDOUT", "transient"],
  ["EPIPE", "transient"],
  ["EAI_AGAIN", "transient"],
  ["159", "transient"],
  ["202", "transient"],
  ["203", "transient"],
  ["209", "transient"],
  ["210", "transient"],
  ["241", "transient"],
  ["242", "transient"],
  ["285", "transient"],
  ["286", "transient"],
  ["319", "transient"],
  ["999", "transient"],
  ["60", "transient"],
  ["164", "auth"],
  ["497", "auth"],
  ["192", "auth"],
  ["193", "auth"],
  ["194", "auth"],
  ["516", "auth"],
  ["6", "data"],
  ["26", "data"],
  ["27", "data"],
  ["38", "data"],
  ["41", "data"],
  ["53", "data"],
  ["69", "data"],
  ["70", "data"],
  ["72", "data"],
  ["117", "data"],
  ["321", "data"],
  ["349", "data"],
] as const;

const Known = Schema.Literals(CODES.map(([code]) => code));

const kindOf = (code: (typeof CODES)[number][0]) => CODES.find(([known]) => known === code)?.[1];

describe("classifyClickhouseError", () => {
  it.prop(
    "classifies an error by the code ClickHouse or the network gives it, whatever its message",
    [Known, Schema.String],
    ([code, message]) => {
      expect(classifyClickhouseError(Object.assign(new Error(message), { code }))?.kind).toBe(
        kindOf(code),
      );
    },
  );

  it.prop(
    "leaves an error with a code it does not know unclassified",
    [Schema.String.check(Schema.isPattern(/^(?!(?:E[A-Z_]+|\d+)$)/)), Schema.String],
    ([code, message]) => {
      expect(classifyClickhouseError(Object.assign(new Error(message), { code }))).toBeUndefined();
    },
  );

  it.prop(
    "leaves an error without a code unclassified unless it is the client's timeout",
    [Schema.String.check(Schema.isPattern(/^(?!Timeout error\.?$)/))],
    ([message]) => {
      expect(classifyClickhouseError(new Error(message))).toBeUndefined();
    },
  );

  it.prop(
    "classifies the client's timeout as transient whatever else the error carries",
    [Schema.Literals(["Timeout error.", "Timeout error"])],
    ([message]) => {
      expect(classifyClickhouseError(new Error(message))?.kind).toBe("transient");
    },
  );

  it.prop(
    "leaves a value that is not an error unclassified",
    [Schema.Union([Schema.String, Schema.Finite, Schema.Null, Schema.Undefined])],
    ([value]) => {
      expect(classifyClickhouseError(value)).toBeUndefined();
    },
  );
});
