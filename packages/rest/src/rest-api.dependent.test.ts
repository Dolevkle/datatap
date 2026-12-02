import { createPipeline, memory } from "@datatap/core";
import type { ProgressEvent } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";

listenDuringTests();

const API = "https://api.example.com";

const Scenario = Schema.Struct({
  childCounts: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))).check(
    Schema.isBetweenLength(1, 5),
  ),
  parentPageSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  childPageSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
});

const parentId = (index: number) => 1000 + index;

const offsetPages = (count: number, pageSize: number) => Math.floor(count / pageSize) + 1;

const pageNumberPages = (count: number, pageSize: number) => Math.ceil(count / pageSize) + 1;

describe("dependent resources", () => {
  it.effect.prop(
    "load the children of each parent in parent order then page order, tagged with the parent fields",
    [Scenario],
    ([{ childCounts, parentPageSize, childPageSize }]) =>
      Effect.promise(async () => {
        const calls: Array<string> = [];
        const parents = childCounts.map((_, index) => ({
          id: parentId(index),
          meta: { name: `parent-${index}` },
        }));

        server.resetHandlers();
        server.use(
          http.get(`${API}/parents`, ({ request }) => {
            const url = new URL(request.url);
            const offset = Number(url.searchParams.get("offset"));
            const limit = Number(url.searchParams.get("limit"));

            calls.push(`${url.pathname}${url.search}`);

            return HttpResponse.json(parents.slice(offset, offset + limit));
          }),
          http.get(`${API}/parents/:id/items`, ({ request, params }) => {
            const url = new URL(request.url);
            const page = Number(url.searchParams.get("page"));
            const index = Number(params["id"]) - parentId(0);
            const items = Array.from({ length: childCounts[index] ?? 0 }, (_, position) => ({
              id: Number(params["id"]) * 100 + position,
            }));

            calls.push(`${url.pathname}${url.search}`);

            return HttpResponse.json(items.slice((page - 1) * childPageSize, page * childPageSize));
          }),
        );

        const destination = memory();
        const result = await createPipeline({ name: "dependent", destination }).run(
          restApi({
            name: "api",
            client: { baseUrl: API },
            resources: [
              {
                name: "parents",
                endpoint: {
                  path: "parents",
                  params: { state: "all" },
                  paginator: { type: "offset", limit: parentPageSize },
                },
              },
              {
                name: "items",
                parent: { resource: "parents", include: ["id", "meta.name"] },
                endpoint: { path: "parents/{id}/items", paginator: { type: "page-number" } },
              },
            ],
          }),
        );

        const expectedItems = parents.flatMap((parent, index) =>
          Array.from({ length: childCounts[index] ?? 0 }, (_, position) => ({
            id: parent.id * 100 + position,
            parent: parent.id,
            name: parent.meta.name,
          })),
        );
        const expectedChildCalls = parents.flatMap((parent, index) =>
          Array.from(
            { length: pageNumberPages(childCounts[index] ?? 0, childPageSize) },
            (_, page) => `/parents/${parent.id}/items?page=${page + 1}`,
          ),
        );

        expect(
          (expectedItems.length === 0 ? [] : destination.rows("items")).map((row) => ({
            id: row["id"],
            parent: row["_parents_id"],
            name: row["_parents_meta_name"],
          })),
        ).toStrictEqual(expectedItems);
        expect(result.resources.map((load) => [load.resource, load.rowCount])).toStrictEqual([
          ["parents", parents.length],
          ["items", expectedItems.length],
        ]);
        expect(calls.filter((call) => call.startsWith("/parents/"))).toStrictEqual(
          expectedChildCalls,
        );
        expect(calls.filter((call) => !call.startsWith("/parents/"))).toHaveLength(
          2 * offsetPages(parents.length, parentPageSize),
        );
        expect(
          calls.filter((call) => !call.startsWith("/parents/") && !call.includes("state=all")),
        ).toStrictEqual([]);
      }),
    { arbitrary: { runs: 40 } },
  );
});

const Kept = Schema.Array(
  Schema.Struct({
    kept: Schema.Boolean,
    items: Schema.Array(Schema.Boolean).check(Schema.isMaxLength(3)),
  }),
).check(Schema.isBetweenLength(1, 5));

const keepFlagged = (record: JsonObject) => (record["kept"] === true ? record : undefined);

describe("a parent record its own map drops", () => {
  it.effect.prop(
    "has no children fetched or stored, at any depth of the chain",
    [Kept],
    ([parents]) =>
      Effect.promise(async () => {
        const calls: Array<string> = [];
        const parentRows = parents.map(({ kept }, index) => ({ id: parentId(index), kept }));
        const itemRows = (id: number) =>
          (parents[id - parentId(0)]?.items ?? []).map((kept, position) => ({
            id: id * 10 + position,
            kept,
          }));

        server.resetHandlers();
        server.use(
          http.get(`${API}/parents`, () => HttpResponse.json(parentRows)),
          http.get(`${API}/parents/:id/items`, ({ request, params }) => {
            calls.push(new URL(request.url).pathname);

            return HttpResponse.json(itemRows(Number(params["id"])));
          }),
          http.get(`${API}/items/:id/notes`, ({ request, params }) => {
            calls.push(new URL(request.url).pathname);

            return HttpResponse.json([{ id: Number(params["id"]) * 10 }]);
          }),
        );

        const destination = memory();

        await createPipeline({ name: "dropped", destination }).run(
          restApi({
            name: "api",
            client: { baseUrl: API },
            resources: [
              { name: "parents", map: keepFlagged },
              {
                name: "items",
                parent: { resource: "parents", include: ["id"] },
                endpoint: "parents/{id}/items",
                map: keepFlagged,
              },
              {
                name: "notes",
                parent: { resource: "items", include: ["id"] },
                endpoint: "items/{id}/notes",
              },
            ],
          }),
        );

        const rowsOf = (table: string) =>
          destination.tables().some((schema) => schema.name === table)
            ? destination.rows(table)
            : [];
        const keptParents = parentRows.filter(({ kept }) => kept).map(({ id }) => id);
        const keptItems = keptParents.flatMap((id) =>
          itemRows(id)
            .filter(({ kept }) => kept)
            .map((item) => ({ id: item.id, parent: id })),
        );

        expect(rowsOf("parents").map((row) => row["id"])).toStrictEqual(keptParents);
        expect(
          rowsOf("items").map((row) => ({ id: row["id"], parent: row["_parents_id"] })),
        ).toStrictEqual(keptItems);
        expect(
          rowsOf("notes").map((row) => ({ id: row["id"], item: row["_items_id"] })),
        ).toStrictEqual(keptItems.map(({ id }) => ({ id: id * 10, item: id })));
        expect(calls.filter((call) => call.startsWith("/parents/"))).toStrictEqual(
          [...keptParents, ...keptParents].map((id) => `/parents/${id}/items`),
        );
        expect(calls.filter((call) => call.startsWith("/items/"))).toStrictEqual(
          keptItems.map(({ id }) => `/items/${id}/notes`),
        );
      }),
    { arbitrary: { runs: 40 } },
  );
});

describe("dependent resource events", () => {
  it("reports no estimated total for a child, even when the parent reports one", async () => {
    const events: Array<ProgressEvent> = [];

    server.use(
      http.get(`${API}/parents`, () =>
        HttpResponse.json({ rows: [{ id: 1 }, { id: 2 }], total: 2 }),
      ),
      http.get(`${API}/parents/:id/items`, () =>
        HttpResponse.json({ rows: [{ id: 7 }], total: 99 }),
      ),
    );

    await createPipeline({ name: "totals", destination: memory() }).run(
      restApi({
        name: "api",
        client: { baseUrl: API },
        resources: [
          {
            name: "parents",
            endpoint: {
              path: "parents",
              dataPath: "rows",
              paginator: { type: "offset", limit: 5, totalPath: "total" },
            },
          },
          {
            name: "items",
            parent: { resource: "parents" },
            endpoint: {
              path: "parents/{id}/items",
              dataPath: "rows",
              paginator: { type: "offset", limit: 5, totalPath: "total" },
            },
          },
        ],
      }),
      { onProgress: (event) => events.push(event) },
    );

    const totals = events.flatMap((event) =>
      event.kind === "batch-loaded" ? [[event.resource, event.estimatedTotal]] : [],
    );

    expect(totals).toStrictEqual([
      ["parents", 2],
      ["items", undefined],
    ]);
  });
});
