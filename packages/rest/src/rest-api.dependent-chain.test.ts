import { RunError, createPipeline, memory } from "@datatap/core";
import { describe, expect, it } from "vite-plus/test";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";

listenDuringTests();

const API = "https://api.example.com";

describe("a child with an incremental cursor", () => {
  it("sends its own cursor to every parent's request and never the parent's", async () => {
    const calls: Array<string> = [];
    let comments = [
      { id: 11, at: "2026-02-01" },
      { id: 12, at: "2026-02-02" },
      { id: 21, at: "2026-02-03" },
    ];

    server.use(
      http.get(`${API}/issues`, ({ request }) => {
        calls.push(request.url.replace(API, ""));

        return HttpResponse.json([
          { number: 1, updated: "2026-03-01" },
          { number: 2, updated: "2026-03-02" },
        ]);
      }),
      http.get(`${API}/issues/:number/comments`, ({ request, params }) => {
        const since = new URL(request.url).searchParams.get("since") ?? "";

        calls.push(request.url.replace(API, ""));

        return HttpResponse.json(
          comments.filter(
            (comment) =>
              String(comment.id).startsWith(String(params["number"])) && comment.at >= since,
          ),
        );
      }),
    );

    const destination = memory();
    const pipeline = createPipeline({ name: "chain", destination });
    const github = restApi({
      name: "github",
      client: { baseUrl: API, paginator: { type: "single-page" } },
      resources: [
        {
          name: "issues",
          incremental: { field: "updated", param: "updated_since", start: "2026-01-01" },
        },
        {
          name: "comments",
          write: "merge",
          primaryKey: "id",
          parent: { resource: "issues", include: ["number"] },
          endpoint: "issues/{number}/comments",
          incremental: { field: "at", param: "since", start: "2026-01-01" },
        },
      ],
    });

    const first = await pipeline.run(github);

    comments = [...comments, { id: 13, at: "2026-02-04" }];
    const second = await pipeline.run(github);

    expect(first.resources.map((load) => load.rowCount)).toStrictEqual([2, 3]);
    expect(second.resources.map((load) => load.rowCount)).toStrictEqual([0, 1]);
    expect(
      destination.rows("comments").map((row) => [row["id"], row["_issues_number"]]),
    ).toStrictEqual([
      [11, 1],
      [12, 1],
      [21, 2],
      [13, 1],
    ]);
    expect(calls).toStrictEqual([
      "/issues?updated_since=2026-01-01",
      "/issues",
      "/issues/1/comments?since=2026-01-01",
      "/issues/2/comments?since=2026-01-01",
      "/issues?updated_since=2026-03-02",
      "/issues",
      "/issues/1/comments?since=2026-02-03",
      "/issues/2/comments?since=2026-02-03",
    ]);
  });
});

describe("a chain of three resources", () => {
  it("reads each placeholder from the parent's raw record, even after the parent's map drops the field", async () => {
    server.use(
      http.get(`${API}/orgs`, () => HttpResponse.json([{ login: "acme", plan: "pro" }])),
      http.get(`${API}/orgs/:login/repos`, ({ params }) =>
        HttpResponse.json([
          { slug: `${String(params["login"])}-web`, stars: 3 },
          { slug: `${String(params["login"])}-api`, stars: 5 },
        ]),
      ),
      http.get(`${API}/repos/:slug/issues`, ({ params }) =>
        HttpResponse.json([{ id: `${String(params["slug"])}#1` }]),
      ),
    );

    const destination = memory();

    await createPipeline({ name: "orgs", destination }).run(
      restApi({
        name: "api",
        client: { baseUrl: API },
        resources: [
          { name: "orgs", map: () => ({ kept: true }) },
          {
            name: "repos",
            parent: { resource: "orgs", include: ["plan"] },
            endpoint: "orgs/{login}/repos",
            map: (repo) => ({ stars: repo["stars"] }),
          },
          {
            name: "issues",
            parent: { resource: "repos", include: ["slug", "stars"] },
            endpoint: "repos/{slug}/issues",
          },
        ],
      }),
    );

    expect(destination.rows("repos")).toMatchObject([
      { stars: 3, _orgs_plan: "pro" },
      { stars: 5, _orgs_plan: "pro" },
    ]);
    expect(
      destination.rows("issues").map((row) => [row["id"], row["_repos_slug"], row["_repos_stars"]]),
    ).toStrictEqual([
      ["acme-web#1", "acme-web", 3],
      ["acme-api#1", "acme-api", 5],
    ]);
  });
});

describe("included parent fields", () => {
  it("fail the run instead of overwriting a field the child's map produced", async () => {
    server.use(
      http.get(`${API}/parents`, () => HttpResponse.json([{ id: 1 }])),
      http.get(`${API}/parents/:id/items`, () => HttpResponse.json([{ id: 9 }])),
    );

    const failure = await createPipeline({ name: "conflict", destination: memory() })
      .run(
        restApi({
          name: "api",
          client: { baseUrl: API },
          resources: [
            { name: "parents" },
            {
              name: "items",
              parent: { resource: "parents", include: ["id"] },
              endpoint: "parents/{id}/items",
              map: (item) => ({ id: item["id"], _parents_id: "mine" }),
            },
          ],
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RunError);
    expect(failure).toMatchObject({
      kind: "data",
      retryable: false,
      message: expect.stringContaining('"_parents_id"'),
    });
  });

  it("add no parent field to a child that does not ask for any", async () => {
    server.use(
      http.get(`${API}/parents`, () => HttpResponse.json([{ id: 1, name: "one" }])),
      http.get(`${API}/parents/:id/items`, () => HttpResponse.json([{ id: 9 }])),
    );

    const source = restApi({
      name: "api",
      client: { baseUrl: API },
      resources: [
        { name: "parents" },
        { name: "items", parent: { resource: "parents" }, endpoint: "parents/{id}/items" },
      ],
    });
    const yielded: Array<unknown> = [];

    for await (const page of source.resources[1]?.load({
      lastValue: undefined,
      signal: new AbortController().signal,
      setEstimatedTotal: () => undefined,
    }) ?? []) {
      yielded.push(page);
    }

    expect(yielded).toStrictEqual([[{ id: 9 }]]);
  });

  it("drop a child record the child's map drops, and keep the parent's other children", async () => {
    server.use(
      http.get(`${API}/parents`, () => HttpResponse.json([{ id: 1 }, { id: 2 }])),
      http.get(`${API}/parents/:id/items`, ({ params }) =>
        HttpResponse.json([
          { id: `${String(params["id"])}a`, keep: false },
          { id: `${String(params["id"])}b`, keep: true },
        ]),
      ),
    );

    const destination = memory();

    await createPipeline({ name: "drops", destination }).run(
      restApi({
        name: "api",
        client: { baseUrl: API },
        resources: [
          { name: "parents" },
          {
            name: "items",
            parent: { resource: "parents", include: ["id"] },
            endpoint: "parents/{id}/items",
            map: (item) => (item["keep"] === true ? { id: item["id"] } : undefined),
          },
        ],
      }),
    );

    expect(destination.rows("items").map((row) => [row["id"], row["_parents_id"]])).toStrictEqual([
      ["1b", 1],
      ["2b", 2],
    ]);
  });
});
