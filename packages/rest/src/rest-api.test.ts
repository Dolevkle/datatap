import { createPipeline, memory } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";

listenDuringTests();

const API = "https://api.example.com";

const columnValues = (destination: ReturnType<typeof memory>, table: string, column: string) =>
  destination.rows(table).map((row) => row[column]);

describe("restApi", () => {
  it("pages through Link headers with bearer auth and loads incrementally into a merge table", async () => {
    const seen: Array<{ readonly since: string | null; readonly auth: string | null }> = [];
    let issues = [
      { id: 1, title: "Crash", updated_at: "2026-01-01" },
      { id: 2, title: "Typo", updated_at: "2026-01-02" },
      { id: 3, title: "Docs", updated_at: "2026-01-03" },
    ];

    server.use(
      http.get(`${API}/repos/acme/app/issues`, ({ request }) => {
        const url = new URL(request.url);
        const since = url.searchParams.get("since") ?? "";
        const pageNumber = Number(url.searchParams.get("page") ?? "1");
        const matching = issues.filter((issue) => issue.updated_at >= since);
        const slice = matching.slice((pageNumber - 1) * 2, pageNumber * 2);
        const hasMore = matching.length > pageNumber * 2;

        seen.push({
          since: url.searchParams.get("since"),
          auth: request.headers.get("authorization"),
        });

        return HttpResponse.json(slice, {
          headers: hasMore
            ? {
                link: `<${API}/repos/acme/app/issues?since=${since}&page=${pageNumber + 1}>; rel="next"`,
              }
            : {},
        });
      }),
    );

    const github = restApi({
      name: "github",
      client: {
        baseUrl: `${API}/repos/acme/app`,
        auth: { type: "bearer", token: "secret" },
        paginator: { type: "link-header" },
      },
      resources: [
        {
          name: "issues",
          write: "merge",
          primaryKey: "id",
          incremental: { field: "updated_at", param: "since", start: "2026-01-01" },
        },
      ],
    });
    const destination = memory();
    const pipeline = createPipeline({ name: "github", destination });

    const first = await pipeline.run(github);

    issues = [...issues, { id: 2, title: "Typo fixed", updated_at: "2026-01-04" }].filter(
      (issue, index, all) => all.findLastIndex(({ id }) => id === issue.id) === index,
    );
    const second = await pipeline.run(github);

    expect(first.resources[0]?.rowCount).toBe(3);
    expect(second.resources[0]?.rowCount).toBe(1);
    expect(seen).toStrictEqual([
      { since: "2026-01-01", auth: "Bearer secret" },
      { since: "2026-01-01", auth: "Bearer secret" },
      { since: "2026-01-03", auth: "Bearer secret" },
    ]);
    expect(columnValues(destination, "issues", "title")).toStrictEqual([
      "Crash",
      "Typo fixed",
      "Docs",
    ]);
  });

  it("reads records under a dataPath with offset pagination", async () => {
    const all = Array.from({ length: 5 }, (_, index) => ({ id: index + 1 }));

    server.use(
      http.get(`${API}/users`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get("offset"));
        const limit = Number(url.searchParams.get("limit"));

        return HttpResponse.json({ data: all.slice(offset, offset + limit), total: all.length });
      }),
    );

    const destination = memory();

    await createPipeline({ name: "users", destination }).run(
      restApi({
        name: "crm",
        client: { baseUrl: API },
        resources: [
          {
            name: "users",
            endpoint: {
              path: "/users",
              dataPath: "data",
              paginator: { type: "offset", limit: 2, totalPath: "total" },
            },
          },
        ],
      }),
    );

    expect(columnValues(destination, "users", "id")).toStrictEqual([1, 2, 3, 4, 5]);
  });

  it("follows cursors and page numbers, and filters records with map", async () => {
    server.use(
      http.get(`${API}/events`, ({ request }) => {
        const after = new URL(request.url).searchParams.get("after");

        return HttpResponse.json(
          after === null
            ? {
                items: [
                  { id: 1, kind: "a" },
                  { id: 2, kind: "b" },
                ],
                next: "c1",
              }
            : { items: [{ id: 3, kind: "a" }], next: null },
        );
      }),
      http.get(`${API}/tags`, ({ request }) => {
        const pageNumber = Number(new URL(request.url).searchParams.get("page"));

        return HttpResponse.json(pageNumber <= 2 ? [{ tag: `t${pageNumber}` }] : []);
      }),
    );

    const destination = memory();

    await createPipeline({ name: "mixed", destination }).run(
      restApi({
        name: "app",
        client: { baseUrl: API },
        resources: [
          {
            name: "events",
            endpoint: {
              path: "events",
              paginator: { type: "cursor", path: "next", param: "after" },
            },
            map: (record) => (record["kind"] === "a" ? record : undefined),
          },
          { name: "tags", endpoint: { path: "tags", paginator: { type: "page-number" } } },
        ],
      }),
    );

    expect(columnValues(destination, "events", "id")).toStrictEqual([1, 3]);
    expect(columnValues(destination, "tags", "tag")).toStrictEqual(["t1", "t2"]);
  });

  it("sends query API keys only to its own origin", async () => {
    const keys: Array<string | null> = [];

    server.use(
      http.get(`${API}/files`, ({ request }) => {
        keys.push(new URL(request.url).searchParams.get("key"));

        return HttpResponse.json({
          files: [{ id: 1 }],
          next: "https://cdn.example.net/files?page=2",
        });
      }),
      http.get("https://cdn.example.net/files", ({ request }) => {
        keys.push(new URL(request.url).searchParams.get("key"));

        return HttpResponse.json({ files: [{ id: 2 }] });
      }),
    );

    await createPipeline({ name: "files", destination: memory() }).run(
      restApi({
        name: "storage",
        client: {
          baseUrl: API,
          auth: { type: "api-key", name: "key", value: "k1", location: "query" },
        },
        resources: ["files"],
      }),
    );

    expect(keys).toStrictEqual(["k1", null]);
  });

  it("builds request URLs from the base URL, endpoint, params and incremental cursor", async () => {
    const hrefs: Array<string> = [];

    server.use(
      http.all(`${API}/v1/*`, ({ request }) => {
        hrefs.push(request.url);

        return HttpResponse.json([{ id: 1, at: 7 }]);
      }),
    );

    const pipeline = createPipeline({ name: "urls", destination: memory() });
    const api = restApi({
      name: "api",
      client: { baseUrl: `${API}/v1/` },
      resources: [
        { name: "plain", endpoint: "/renamed" },
        { name: "filtered", endpoint: { path: "filtered", params: { limit: 5, full: true } } },
        { name: "fresh", incremental: { field: "at", param: "since" } },
        {
          name: "mapped",
          incremental: { field: "at", param: "after", toParam: (value) => `id-${value}` },
        },
      ],
    });

    await pipeline.run(api);
    hrefs.length = 0;
    await pipeline.run(api);

    expect(hrefs).toStrictEqual([
      `${API}/v1/renamed`,
      `${API}/v1/filtered?limit=5&full=true`,
      `${API}/v1/fresh?since=7`,
      `${API}/v1/mapped?after=id-7`,
    ]);
  });

  it("sends no incremental parameter before a value is known", async () => {
    const hrefs: Array<string> = [];

    server.use(
      http.get(`${API}/fresh`, ({ request }) => {
        hrefs.push(request.url);

        return HttpResponse.json([{ id: 1, at: 7 }]);
      }),
    );

    await createPipeline({ name: "first", destination: memory() }).run(
      restApi({
        name: "api",
        client: { baseUrl: API },
        resources: [{ name: "fresh", incremental: { field: "at", param: "since" } }],
      }),
    );

    expect(hrefs).toStrictEqual([`${API}/fresh`]);
  });

  it("keeps the write mode of a resource", async () => {
    server.use(http.get(`${API}/things`, () => HttpResponse.json([{ id: 1 }])));

    const destination = memory();
    const pipeline = createPipeline({ name: "writes", destination });
    const api = restApi({
      name: "api",
      client: { baseUrl: API },
      resources: [{ name: "things", write: "replace" }],
    });

    await pipeline.run(api);
    await pipeline.run(api);

    expect(columnValues(destination, "things", "id")).toStrictEqual([1]);
  });
});
