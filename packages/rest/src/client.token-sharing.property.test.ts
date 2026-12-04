import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Option, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import {
  clientLayer,
  getThings,
  issuing,
  liveSignal,
  newController,
  THINGS,
  thingsEndpoint,
  TOKEN_URL,
  tokenEndpoint,
  urlOf,
} from "./oauth2.test-utils.ts";
import type { Fetch } from "./oauth2.test-utils.ts";

listenDuringTests();

const Requests = Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 6 }));

const FailingStatus = Schema.Literals([400, 401, 403, 404, 408, 429, 500, 503]);

describe("requests waiting for one token fetch", () => {
  it.effect.prop(
    "share its failure: one token call, and every request fails with the same message",
    [Requests, FailingStatus],
    ([requests, status]) =>
      Effect.gen(function* () {
        const token = tokenEndpoint(() => new HttpResponse(null, { status, statusText: "Nope" }));

        server.resetHandlers(token.handler, thingsEndpoint());

        const exits = yield* Effect.all(
          Array.from({ length: requests }, () => Effect.exit(getThings(liveSignal()))),
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(clientLayer({ retry: { maxRetries: 0 } })));
        const messages = exits.map((exit) =>
          Exit.isFailure(exit)
            ? Option.match(Cause.findErrorOption(exit.cause), {
                onNone: () => "no typed error",
                onSome: (error) => error.message,
              })
            : "succeeded",
        );

        expect({ tokenCalls: token.calls.length, distinct: new Set(messages).size }).toStrictEqual({
          tokenCalls: 1,
          distinct: 1,
        });
        expect(messages[0]).toBe(`POST ${TOKEN_URL} returned ${status} Nope`);
      }),
    { arbitrary: { runs: 30 } },
  );

  it.effect("start a new fetch when the request that was fetching is aborted", () =>
    Effect.gen(function* () {
      const asked = Promise.withResolvers<void>();
      const token = tokenEndpoint(issuing(3600));
      const authorizations: Array<string | null> = [];
      let tokenCalls = 0;

      server.resetHandlers(
        token.handler,
        http.get(THINGS, ({ request }) => {
          authorizations.push(request.headers.get("authorization"));

          return HttpResponse.json([{ id: 1 }]);
        }),
      );

      const fetch: Fetch = (input, init) => {
        if (urlOf(input) !== TOKEN_URL || tokenCalls > 0) {
          return globalThis.fetch(input, init);
        }

        tokenCalls += 1;

        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          asked.resolve();
        });
      };
      const aborted = newController();
      const fiber = yield* Effect.forkChild(
        Effect.all([Effect.exit(getThings(aborted.signal)), getThings(liveSignal())], {
          concurrency: "unbounded",
        }).pipe(Effect.provide(clientLayer({ fetch, retry: { maxRetries: 0 } }))),
      );

      yield* Effect.promise(() => asked.promise);
      aborted.abort();

      const [abortedExit, survivor] = yield* Fiber.join(fiber);

      expect({
        aborted: Exit.isFailure(abortedExit),
        survivor: survivor.body,
        tokenCalls: token.calls.length,
        authorizations,
      }).toStrictEqual({
        aborted: true,
        survivor: [{ id: 1 }],
        tokenCalls: 1,
        authorizations: ["Bearer tok-1"],
      });
    }),
  );
});
