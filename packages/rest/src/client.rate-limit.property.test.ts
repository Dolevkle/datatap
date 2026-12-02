import { RunError, createPipeline, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";

listenDuringTests();

const API = "https://api.example.com";

const MAX_RETRIES = 2;

const RATE_LIMIT_HINT =
  "Lower client.requestsPerSecond, raise retry.maxRetries, or run less often.";

const HeaderValue = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ,:]{0,24}$/));

const NoiseHeaders = Schema.Struct({
  "x-request-id": Schema.optionalKey(HeaderValue),
  "x-ratelimit-limit": Schema.optionalKey(HeaderValue),
  "x-ratelimit-used": Schema.optionalKey(HeaderValue),
  "x-ratelimit-reset": Schema.optionalKey(HeaderValue),
  "x-ratelimit-resource": Schema.optionalKey(HeaderValue),
});

const RetryAfter = Schema.Union([
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ,:]*[A-Za-z0-9,:][A-Za-z0-9 ,:]*$/)),
  Schema.String.check(Schema.isPattern(/^\d{1,5}$/)),
  Schema.Literals(["Wed, 21 Oct 2015 07:28:00 GMT", "Thu, 01 Jan 2099 00:00:00 GMT"]),
]);

const RateLimitSignal = Schema.Union([
  Schema.Struct({ "retry-after": RetryAfter }),
  Schema.Struct({ "x-ratelimit-remaining": Schema.Literals(["0", " 0", "0 "]) }),
  Schema.Struct({
    "retry-after": RetryAfter,
    "x-ratelimit-remaining": Schema.Literals(["0", "1", "59"]),
  }),
]);

const RemainingNotExactlyZero = Schema.Struct({
  "x-ratelimit-remaining": Schema.optionalKey(
    Schema.Union([
      Schema.String.check(Schema.isPattern(/^[1-9]\d{0,3}$/)),
      Schema.Literals(["", "none", "00", "-1"]),
    ]),
  ),
});

const OtherErrorStatus = Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 })).check(
  Schema.makeFilter((status) => status !== 403),
);

const outcomeOf = async (status: number, headers: Record<string, string>) => {
  let calls = 0;

  server.resetHandlers();
  server.use(
    http.get(`${API}/things`, () => {
      calls += 1;

      return HttpResponse.json({ message: "API rate limit exceeded" }, { status, headers });
    }),
  );

  const error = await createPipeline({ name: "rate-limit", destination: memory() })
    .run(
      restApi({
        name: "api",
        client: {
          baseUrl: API,
          retry: { baseDelayMs: 0, maxDelayMs: 1, maxRetries: MAX_RETRIES },
        },
        resources: ["things"],
      }),
    )
    .then(
      () => undefined,
      (error_: unknown) => error_,
    );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return {
    kind: error.kind,
    retryable: error.retryable,
    hint: error.hint,
    message: error.message,
    calls,
  };
};

describe("403 responses", () => {
  it.effect.prop(
    "fail as a retryable rate-limit, after every retry, when they carry Retry-After or X-RateLimit-Remaining: 0",
    [RateLimitSignal, NoiseHeaders],
    ([signal, noise]) =>
      Effect.promise(async () => {
        expect(await outcomeOf(403, { ...noise, ...signal })).toMatchObject({
          kind: "rate-limit",
          retryable: true,
          hint: RATE_LIMIT_HINT,
          calls: MAX_RETRIES + 1,
        });
      }),
    { arbitrary: { runs: 60 } },
  );

  it.effect.prop(
    "fail at once as auth, with the scopes hint, when they carry neither",
    [RemainingNotExactlyZero, NoiseHeaders],
    ([remaining, noise]) =>
      Effect.promise(async () => {
        expect(await outcomeOf(403, { ...noise, ...remaining })).toMatchObject({
          kind: "auth",
          retryable: false,
          hint: "The credentials were accepted but lack access to this endpoint. Check their scopes.",
          calls: 1,
        });
      }),
    { arbitrary: { runs: 60 } },
  );
});

describe("other error statuses", () => {
  it.effect.prop(
    "classify and retry the same whether or not they carry rate-limit headers",
    [OtherErrorStatus, RateLimitSignal, NoiseHeaders],
    ([status, signal, noise]) =>
      Effect.promise(async () => {
        const plain = await outcomeOf(status, noise);
        const signalled = await outcomeOf(status, { ...noise, ...signal });

        expect(signalled).toStrictEqual(plain);
      }),
    { arbitrary: { runs: 60 } },
  );
});
