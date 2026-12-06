import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { positionValueOf, withoutPositions } from "./position.test-utils.ts";
import { rest } from "./rest.ts";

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

const kept = (record: JsonObject) => Number(record["id"]) % 3 !== 0;

const collect = async (items: AsyncIterable<object> | Iterable<object>) => {
  const yielded: Array<object> = [];

  for await (const item of items) {
    yielded.push(item);
  }

  return yielded;
};

describe("rest load output", () => {
  it.effect.prop(
    "yields one array per fetched page with the records the filter keeps, for parents and children",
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

        const api = rest({ baseUrl: API });
        const parentResource = api.resource("parents", {
          filter: kept,
          paginate: { type: "offset", limit: parentPageSize },
        });
        const itemResource = api.resource("items", {
          path: "parents/{id}/items",
          parent: parentResource,
          include: ["id"],
          filter: kept,
          paginate: { type: "page-number" },
        });
        const context = {
          lastValue: undefined,
          resumeFrom: undefined,
          signal: new AbortController().signal,
          setEstimatedTotal: () => undefined,
        };
        const raw = await Promise.all(
          [parentResource, itemResource].map(async (resource) => collect(resource.load(context))),
        );
        const yielded = raw.map(withoutPositions);

        const fetchedPages = Math.floor(parents.length / parentPageSize) + 1;
        const expectedKinds = Array.from({ length: fetchedPages }, (_, index) => [
          ...((chunks(parents, parentPageSize)[index] ?? []).some(kept) ? ["records"] : []),
          ...(index < fetchedPages - 1 ? ["position"] : []),
        ]).flat();

        expect(
          raw[0]?.map((item) => (positionValueOf(item) === undefined ? "records" : "position")),
        ).toStrictEqual(expectedKinds);
        expect(raw[1]?.filter((item) => positionValueOf(item) !== undefined)).toStrictEqual([]);

        expect(yielded).toStrictEqual([
          chunks(parents, parentPageSize)
            .map((page) => page.filter(kept))
            .filter((page) => page.length > 0),
          parents.filter(kept).flatMap((parent) =>
            chunks(childrenOf(parent.id), childPageSize)
              .map((page) =>
                page.filter(kept).map((child) => ({ ...child, _parents_id: parent.id })),
              )
              .filter((page) => page.length > 0),
          ),
        ]);
      }),
    { arbitrary: { runs: 60 } },
  );
});
