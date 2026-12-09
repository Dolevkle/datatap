import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { dataAt } from "./connection.test-utils.ts";
import { FAMILY_API, ISSUES_QUERY, family } from "./graphql.family.test-utils.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";

listenDuringTests();

const Scenario = Schema.Struct({
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  parents: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 })),
});

const RequestBody = Schema.Struct({ query: Schema.String });

const decodeBody = Schema.decodeUnknownSync(RequestBody);

describe("a graphql resource with a concurrency", () => {
  it.effect.prop(
    "stores children in parent order, with the children of exactly min(concurrency, parents) parents in flight",
    [Scenario],
    ([{ concurrency, parents }]) =>
      Effect.promise(async () => {
        const issues = Array.from({ length: parents }, (_, index) => ({ number: index + 1 }));
        const expectedInFlight = Math.min(concurrency, parents);
        const started = Promise.withResolvers<void>();
        let inFlight = 0;
        let maxInFlight = 0;

        server.resetHandlers(
          http.post(FAMILY_API, async ({ request }) => {
            const { query } = decodeBody(await request.json());

            if (query === ISSUES_QUERY) {
              return HttpResponse.json(
                dataAt("repository.issues", {
                  nodes: issues,
                  pageInfo: { hasNextPage: false },
                }),
              );
            }

            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);

            if (inFlight >= expectedInFlight) {
              started.resolve();
            }

            await started.promise;
            inFlight -= 1;

            return HttpResponse.json(
              dataAt("repository.issue.comments", {
                nodes: [{ id: 1 }],
                pageInfo: { hasNextPage: false },
              }),
            );
          }),
        );

        const destination = memory();

        await datatap({ destination }).run(family(concurrency).comments);

        expect({
          rows: destination.rows("comments").map((row) => row["_issues_number"]),
          maxInFlight,
        }).toStrictEqual({
          rows: issues.map(({ number }) => number),
          maxInFlight: expectedInFlight,
        });
      }),
    { arbitrary: { runs: 25 } },
  );
});
