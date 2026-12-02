import { RunError, createPipeline, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";
import type { RestResourceOptions } from "./types.ts";

listenDuringTests();

const API = "https://api.example.com";

const CodeUnits = Schema.Array(
  Schema.Union([
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xff_ff })),
    Schema.Literals([0x2e, 0x2f, 0x3f, 0x23, 0x25, 0x20, 0x41]),
  ]),
).check(Schema.isMaxLength(6));

const UnsafeInteger = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThan(Number.MAX_SAFE_INTEGER)),
  Schema.Finite.check(Schema.isLessThan(Number.MIN_SAFE_INTEGER)),
]);

const Scalar = Schema.Union([
  CodeUnits,
  Schema.Literals([".", "..", ""]),
  Schema.Finite,
  UnsafeInteger,
  Schema.Boolean,
]);

const isUsable = (value: string | number | boolean) => {
  if (typeof value === "string") {
    return value !== "" && value !== "." && value !== ".." && value.isWellFormed();
  }

  return typeof value === "boolean" || Number.isSafeInteger(value) || !Number.isInteger(value);
};

const Unusable = Schema.Literals(["missing", "null", "object", "array"]);

const loadOnce = async (parent: JsonObject, resources: ReadonlyArray<RestResourceOptions>) => {
  const requests: Array<string> = [];

  server.resetHandlers();
  server.use(
    http.get(`${API}/parents`, () => HttpResponse.json([parent])),
    http.get(`${API}/parents/*`, ({ request }) => {
      requests.push(new URL(request.url).pathname);

      return HttpResponse.json([{ id: 1 }]);
    }),
  );

  const outcome = await createPipeline({ name: "outcome", destination: memory() })
    .run(restApi({ name: "api", client: { baseUrl: API }, resources }))
    .then(
      () => ({ kind: "loaded" }) as const,
      (error: unknown) =>
        error instanceof RunError
          ? ({ kind: error.kind, message: error.message } as const)
          : ({ kind: "unexpected", message: String(error) } as const),
    );

  return { requests, outcome };
};

describe("dependent resource paths", () => {
  it.effect.prop(
    "reach the parent's value in exactly one non-empty segment, or fail as a data error when it cannot be one",
    [Scalar],
    ([scalar]) =>
      Effect.promise(async () => {
        const value = typeof scalar === "object" ? String.fromCharCode(...scalar) : scalar;
        const { requests, outcome } = await loadOnce({ ref: value }, [
          { name: "parents" },
          { name: "items", parent: { resource: "parents" }, endpoint: "parents/{ref}/items" },
        ]);
        expect({
          kind: outcome.kind,
          segments: requests.map((path) => path.split("/")),
        }).toStrictEqual(
          isUsable(value)
            ? {
                kind: "loaded",
                segments: [["", "parents", encodeURIComponent(String(value)), "items"]],
              }
            : { kind: "data", segments: [] },
        );
      }),
    { arbitrary: { runs: 150 } },
  );

  it.effect.prop(
    "fail the run as a data error naming the child, the placeholder and the parent URL when the value is unusable",
    [Unusable],
    ([unusable]) =>
      Effect.promise(async () => {
        const parent = {
          missing: { other: 1 },
          null: { ref: { id: null } },
          object: { ref: { id: { deep: 1 } } },
          array: { ref: { id: [1] } },
        }[unusable];
        const { requests, outcome } = await loadOnce(parent, [
          { name: "parents" },
          { name: "items", parent: { resource: "parents" }, endpoint: "parents/{ref.id}/items" },
        ]);

        expect({ ...outcome, requests }).toStrictEqual({
          kind: "data",
          message: expect.stringMatching(
            /"items".*\{ref\.id\}.*https:\/\/api\.example\.com\/parents/,
          ),
          requests: [],
        });
      }),
    { arbitrary: { runs: 40 } },
  );
});
