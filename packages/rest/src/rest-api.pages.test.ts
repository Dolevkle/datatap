import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";

listenDuringTests();

const API = "https://api.example.com";

const Scenario = Schema.Struct({
  childCounts: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))).check(
    Schema.isBetweenLength(0, 5),
  ),
  parentPageSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  childPageSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
});

const chunks = <A>(items: ReadonlyArray<A>, size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

const kept = (record: JsonObject) => (Number(record["id"]) % 3 === 0 ? undefined : record);

const collect = async (items: AsyncIterable<object> | Iterable<object>) => {
  const yielded: Array<object> = [];

  for await (const item of items) {
    yielded.push(item);
  }

  return yielded;
};

describe("restApi load output", () => {
  it.effect.prop(
    "yields one array per fetched page with records left after map, for parents and children",
    [Scenario],
    ([{ childCounts, parentPageSize, childPageSize }]) =>
      Effect.promise(async () => {
        const parents = childCounts.map((_, index) => ({ id: 10 + index }));
        const childrenOf = (id: number) =>
          Array.from({ length: childCounts[id - 10] ?? 0 }, (_, position) => ({
            id: id * 10 + position,
          }));

        server.resetHandlers();
        server.use(
          http.get(`${API}/parents`, ({ request }) => {
            const url = new URL(request.url);
            const offset = Number(url.searchParams.get("offset"));

            return HttpResponse.json(parents.slice(offset, offset + parentPageSize));
          }),
          http.get(`${API}/parents/:id/items`, ({ request, params }) => {
            const page = Number(new URL(request.url).searchParams.get("page"));

            return HttpResponse.json(
              childrenOf(Number(params["id"])).slice(
                (page - 1) * childPageSize,
                page * childPageSize,
              ),
            );
          }),
        );

        const source = restApi({
          name: "api",
          client: { baseUrl: API },
          resources: [
            {
              name: "parents",
              map: kept,
              endpoint: { path: "parents", paginator: { type: "offset", limit: parentPageSize } },
            },
            {
              name: "items",
              map: kept,
              parent: { resource: "parents", include: ["id"] },
              endpoint: { path: "parents/{id}/items", paginator: { type: "page-number" } },
            },
          ],
        });
        const context = {
          lastValue: undefined,
          signal: new AbortController().signal,
          setEstimatedTotal: () => undefined,
        };
        const yielded = await Promise.all(
          source.resources.map(async (resource) => collect(resource.load(context))),
        );

        expect(yielded).toStrictEqual([
          chunks(parents, parentPageSize)
            .map((page) => page.filter((parent) => kept(parent) !== undefined))
            .filter((page) => page.length > 0),
          parents
            .filter((parent) => kept(parent) !== undefined)
            .flatMap((parent) =>
              chunks(childrenOf(parent.id), childPageSize)
                .map((page) =>
                  page
                    .filter((child) => kept(child) !== undefined)
                    .map((child) => ({ ...child, _parents_id: parent.id })),
                )
                .filter((page) => page.length > 0),
            ),
        ]);
      }),
    { arbitrary: { runs: 60 } },
  );
});
