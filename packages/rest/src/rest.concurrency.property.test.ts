import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const Scenario = Schema.Struct({
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  childCounts: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))).check(
    Schema.isBetweenLength(1, 6),
  ),
  childPageSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
});

describe("rest concurrency", () => {
  it.effect.prop(
    "stores children in parent order then page order, with the children of exactly min(concurrency, parents) parents in flight",
    [Scenario],
    ([{ concurrency, childCounts, childPageSize }]) =>
      Effect.promise(async () => {
        const parents = childCounts.map((_, index) => ({ id: index + 1 }));
        const childrenOf = (id: number) =>
          Array.from({ length: childCounts[id - 1] ?? 0 }, (_, position) => ({
            id: id * 10 + position,
          }));
        const expectedInFlight = Math.min(concurrency, parents.length);
        const started = Promise.withResolvers<void>();
        let inFlight = 0;
        let maxInFlight = 0;

        server.resetHandlers();
        server.use(
          http.get(`${API}/parents`, () => HttpResponse.json(parents)),
          http.get(`${API}/parents/:id/items`, async ({ request, params }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);

            if (inFlight >= expectedInFlight) {
              started.resolve();
            }

            await started.promise;
            inFlight -= 1;

            const page = Number(new URL(request.url).searchParams.get("page"));

            return HttpResponse.json(
              childrenOf(Number(params["id"])).slice(
                (page - 1) * childPageSize,
                page * childPageSize,
              ),
            );
          }),
        );

        const api = rest({ baseUrl: API, concurrency });
        const items = api.resource("items", {
          path: "parents/{id}/items",
          parent: api.resource("parents"),
          include: ["id"],
          paginate: { type: "page-number" },
        });
        const destination = memory();

        await datatap({ destination }).run(items);

        const expected = parents.flatMap(({ id }) => childrenOf(id).map((child) => [child.id, id]));

        expect({
          rows: (expected.length === 0 ? [] : destination.rows("items")).map((row) => [
            row["id"],
            row["_parents_id"],
          ]),
          maxInFlight,
        }).toStrictEqual({ rows: expected, maxInFlight: expectedInFlight });
      }),
    { arbitrary: { runs: 80 } },
  );
});
