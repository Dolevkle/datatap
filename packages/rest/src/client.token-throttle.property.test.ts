import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import {
  clientLayer,
  getThings,
  liveSignal,
  THINGS,
  thingsEndpoint,
  TOKEN_URL,
  urlOf,
} from "./oauth2.test-utils.ts";
import type { Fetch } from "./oauth2.test-utils.ts";

listenDuringTests();

const Requests = Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 6 }));

describe("requests that waited for a slow token fetch", () => {
  it.effect.prop(
    "start at least 1 / requestsPerSecond apart once the token arrives",
    [Requests],
    ([requests]) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const asked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const starts: Array<number> = [];
        const started: Array<PromiseWithResolvers<void>> = Array.from({ length: requests }, () =>
          Promise.withResolvers<void>(),
        );

        server.resetHandlers(
          http.post(TOKEN_URL, async () => {
            asked.resolve();
            await release.promise;

            return HttpResponse.json({ access_token: "tok" });
          }),
          thingsEndpoint(),
        );

        const fetch: Fetch = (input, init) => {
          if (urlOf(input) === THINGS) {
            started[starts.length]?.resolve();
            starts.push(clock.currentTimeMillisUnsafe());
          }

          return globalThis.fetch(input, init);
        };
        const fiber = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: requests }, () => getThings(liveSignal())),
            { concurrency: "unbounded" },
          ).pipe(Effect.provide(clientLayer({ fetch, requestsPerSecond: 10 }))),
        );

        yield* Effect.promise(() => asked.promise);
        yield* TestClock.adjust(requests * 100);
        release.resolve();

        for (const start of started) {
          yield* Effect.promise(() => start.promise);
          yield* TestClock.adjust(100);
        }

        yield* Fiber.join(fiber);

        const first = starts[0] ?? 0;

        expect(starts.map((start) => start - first)).toStrictEqual(
          Array.from({ length: requests }, (_, index) => index * 100),
        );
      }),
    { arbitrary: { runs: 10 } },
  );
});
