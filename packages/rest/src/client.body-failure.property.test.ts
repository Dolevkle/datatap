import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { http, HttpResponse } from "msw/http";

import { RestClient } from "./client.ts";
import type { BodyFailureOf } from "./failure.ts";
import { isJsonObject } from "./json.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { API, liveSignal, TOKEN_URL, tokenEndpoint } from "./oauth2.test-utils.ts";
import { oauth2ClientCredentials } from "./auth.ts";
import { makeTokenCache } from "./token-cache.ts";
import type { RestOptions } from "./types.ts";

listenDuringTests();

const THINGS = `${API}/things`;

const MAX_RETRIES = 3;

const Retryable = Schema.Literals(["rate-limit", "transient"]);

const Final = Schema.Literals(["data", "auth"]);

const Hint = Schema.UndefinedOr(Schema.String.check(Schema.isPattern(/^[A-Za-z .]{1,20}$/)));

const Message = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 .:]{0,40}$/));

const rejectsErrors =
  (kind: typeof Retryable.Type | typeof Final.Type, hint: string | undefined): BodyFailureOf =>
  (_headers, body) =>
    isJsonObject(body) && "errors" in body ? { kind, hint, message: "errors in body" } : undefined;

const layerOf = (options: Omit<RestOptions, "baseUrl">) =>
  RestClient.layer({ baseUrl: API, ...options }, Ref.makeUnsafe(0), makeTokenCache());

const getThings = (failureOf: BodyFailureOf | undefined) =>
  Effect.gen(function* () {
    const client = yield* RestClient;

    return yield* client.get({
      request: { method: "GET", url: new URL(THINGS) },
      headers: new Headers(),
      signal: liveSignal(),
      failureOf,
    });
  });

const failingFirst = (failures: number, headers: Record<string, string> = {}) => {
  let calls = 0;

  server.resetHandlers(
    http.get(THINGS, () => {
      calls += 1;

      return calls <= failures
        ? HttpResponse.json({ errors: [{ message: "nope" }] }, { headers })
        : HttpResponse.json([{ id: calls }]);
    }),
  );

  return { calls: () => calls };
};

describe("a 200 whose body the hook rejects", () => {
  it.effect.prop(
    "is retried while the kind is retryable, then succeeds or fails with that kind",
    [Retryable, Hint, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_RETRIES + 2 }))],
    ([kind, hint, failures]) =>
      Effect.gen(function* () {
        const seen = failingFirst(failures);
        const outcome = yield* getThings(rejectsErrors(kind, hint)).pipe(
          Effect.provide(
            layerOf({ retry: { baseDelayMs: 0, maxDelayMs: 1, maxRetries: MAX_RETRIES } }),
          ),
          Effect.match({
            onSuccess: () => ({ outcome: "success" as const }),
            onFailure: (error) => ({
              outcome: "failure" as const,
              tag: error._tag,
              kind: error.kind,
              status: error._tag === "HttpError" ? error.status : undefined,
              hint: error._tag === "HttpError" ? error.hint : undefined,
            }),
          }),
        );

        expect({ ...outcome, calls: seen.calls() }).toStrictEqual(
          failures <= MAX_RETRIES
            ? { outcome: "success", calls: failures + 1 }
            : {
                outcome: "failure",
                tag: "HttpError",
                kind,
                status: 200,
                hint,
                calls: MAX_RETRIES + 1,
              },
        );
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "waits as long as Retry-After says before the next request",
    [
      Retryable,
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 })),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_RETRIES })),
    ],
    ([kind, seconds, retries]) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const starts: Array<number> = [];
        const arrived: Array<PromiseWithResolvers<void>> = Array.from({ length: retries + 1 }, () =>
          Promise.withResolvers<void>(),
        );

        server.resetHandlers(
          http.get(THINGS, () => {
            arrived[starts.length]?.resolve();
            starts.push(clock.currentTimeMillisUnsafe());

            return HttpResponse.json(
              { errors: [] },
              { headers: { "retry-after": String(seconds) } },
            );
          }),
        );

        const fiber = yield* Effect.forkChild(
          getThings(rejectsErrors(kind, undefined)).pipe(
            Effect.provide(
              layerOf({ retry: { baseDelayMs: 1, maxDelayMs: 60_000, maxRetries: retries } }),
            ),
            Effect.result,
          ),
        );

        for (const request of arrived) {
          yield* Effect.promise(() => request.promise);
          yield* TestClock.adjust(seconds * 1000);
        }

        yield* Fiber.join(fiber);

        const first = starts[0] ?? 0;

        expect(starts.map((start) => start - first)).toStrictEqual(
          Array.from({ length: retries + 1 }, (_, index) => index * seconds * 1000),
        );
      }),
    { arbitrary: { runs: 15 } },
  );

  it.effect.prop(
    "fails after one request with its own kind and hint when the kind is data or auth",
    [Final, Hint, Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 }))],
    ([kind, hint, seconds]) =>
      Effect.gen(function* () {
        const seen = failingFirst(MAX_RETRIES + 2, { "retry-after": String(seconds) });
        const result = yield* getThings(rejectsErrors(kind, hint)).pipe(
          Effect.provide(
            layerOf({ retry: { baseDelayMs: 0, maxDelayMs: 1, maxRetries: MAX_RETRIES } }),
          ),
          Effect.result,
        );

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "HttpError", status: 200, kind, hint, retryAfterMs: seconds * 1000 },
        });
        expect(seen.calls()).toBe(1);
      }),
    { arbitrary: { runs: 30 } },
  );
});

const bodyOf = (failureOf: BodyFailureOf | undefined) =>
  getThings(failureOf).pipe(
    Effect.provide(layerOf({ retry: { maxRetries: 0 } })),
    Effect.map((response) => response.body),
  );

describe("a response the hook accepts", () => {
  const Body = Schema.Array(
    Schema.Struct({
      id: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
      name: Message,
    }),
  );

  it.effect.prop(
    "gives the same result with a hook that returns undefined as with no hook",
    [Body, Schema.Boolean],
    ([records, wrapped]) =>
      Effect.gen(function* () {
        const body = wrapped ? { data: records } : records;
        let calls = 0;

        server.resetHandlers(
          http.get(THINGS, () => {
            calls += 1;

            return HttpResponse.json(body);
          }),
        );

        const without = yield* bodyOf(undefined);
        const accepting = yield* bodyOf(() => undefined);

        expect(accepting).toStrictEqual(without);
        expect(accepting).toEqual(body);
        expect(calls).toBe(2);
      }),
    { arbitrary: { runs: 25 } },
  );
});

const Token = Schema.Union([
  Schema.String.check(Schema.isPattern(/^Z[\w"\\%+/=.~-]{11,40}$/)),
  Schema.String.check(Schema.isPattern(/^Z\w{10,30}\\$/)),
]);

const Secret = Schema.String.check(Schema.isPattern(/^Q[\w"\\%+/=:. ~-]{6,29}\w$/));

const Format = Schema.Literals(["raw", "bearer", "form"]);

const formatted = (format: typeof Format.Type, value: string) => {
  switch (format) {
    case "raw": {
      return value;
    }
    case "bearer": {
      return `Authorization: Bearer ${value}`;
    }
    case "form": {
      return new URLSearchParams({ value }).toString();
    }
  }
};

const shown = (format: typeof Format.Type) =>
  format === "form" ? "value=[redacted]" : formatted(format, "[redacted]");

const spellingsOf = (value: string) => [
  value,
  JSON.stringify(value).slice(1, -1),
  encodeURIComponent(value),
  new URLSearchParams({ value }).toString().slice("value=".length),
];

const echoesMessage: BodyFailureOf = (_headers, body) =>
  isJsonObject(body) && typeof body["message"] === "string"
    ? { kind: "data", hint: undefined, message: body["message"] }
    : undefined;

describe("the message of a body failure", () => {
  it.effect.prop(
    "never contains the access token the request carried or the client secret, and is cut to 200 characters",
    [
      Token,
      Secret,
      Format,
      Format,
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 260 })),
    ],
    ([token, secret, tokenFormat, secretFormat, padding]) =>
      Effect.gen(function* () {
        const tokens = tokenEndpoint(() => HttpResponse.json({ access_token: token }));

        server.resetHandlers(
          tokens.handler,
          http.get(THINGS, ({ request }) => {
            const carried = (request.headers.get("authorization") ?? "").slice("Bearer ".length);

            return HttpResponse.json({
              message: `${".".repeat(padding)}${formatted(tokenFormat, carried)} ${formatted(secretFormat, secret)}`,
            });
          }),
        );

        const result = yield* getThings(echoesMessage).pipe(
          Effect.provide(
            layerOf({
              auth: oauth2ClientCredentials({
                tokenUrl: TOKEN_URL,
                clientId: "client",
                clientSecret: secret,
              }),
              retry: { maxRetries: 0 },
            }),
          ),
          Effect.flip,
        );
        const message = result.message;
        const leaked = [...spellingsOf(token), ...spellingsOf(secret)].filter((spelling) =>
          message.includes(spelling),
        );
        const echo = `${".".repeat(padding)}${shown(tokenFormat)} ${shown(secretFormat)}`;

        expect({ leaked, message }).toStrictEqual({
          leaked: [],
          message: `GET ${THINGS} returned 200 OK: ${echo.slice(0, 200)}`,
        });
      }),
    { arbitrary: { runs: 60 } },
  );
});
