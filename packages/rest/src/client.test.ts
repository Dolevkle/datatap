import { createPipeline, memory } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";

listenDuringTests();

const API = "https://api.example.com";

const runOnce = (options: { readonly maxRetries?: number } = {}) =>
  createPipeline({ name: "client", destination: memory() }).run(
    restApi({
      name: "api",
      client: { baseUrl: API, retry: { baseDelayMs: 0, maxRetries: options.maxRetries ?? 3 } },
      resources: ["things"],
    }),
  );

const respondInOrder = (responses: ReadonlyArray<() => Response>) => {
  let calls = 0;

  server.use(
    http.get(`${API}/things`, () => {
      const respond =
        responses[Math.min(calls, responses.length - 1)] ?? (() => HttpResponse.json([]));

      calls += 1;

      return respond();
    }),
  );

  return () => calls;
};

describe("retries", () => {
  it("retries server errors and succeeds", async () => {
    const calls = respondInOrder([
      () => new HttpResponse(null, { status: 503 }),
      () => new HttpResponse(null, { status: 502 }),
      () => HttpResponse.json([{ id: 1 }]),
    ]);

    const result = await runOnce();

    expect(result.resources[0]?.rowCount).toBe(1);
    expect(calls()).toBe(3);
  });

  it("retries rate limits that carry Retry-After", async () => {
    const calls = respondInOrder([
      () => new HttpResponse(null, { status: 429, headers: { "retry-after": "0" } }),
      () => HttpResponse.json([{ id: 1 }]),
    ]);

    await runOnce();

    expect(calls()).toBe(2);
  });

  it("fails at once on client errors, quoting the response", async () => {
    const calls = respondInOrder([
      () => HttpResponse.json({ error: "not found" }, { status: 404 }),
    ]);

    await expect(runOnce()).rejects.toMatchObject({
      _tag: "ExtractError",
      resource: "things",
      message: `Resource "things" failed: GET ${API}/things returned 404 Not Found: {"error":"not found"}`,
    });
    expect(calls()).toBe(1);
  });

  it("gives up after the configured number of retries", async () => {
    const calls = respondInOrder([() => new HttpResponse("down", { status: 500 })]);

    await expect(runOnce({ maxRetries: 2 })).rejects.toMatchObject({
      message: `Resource "things" failed: GET ${API}/things returned 500 Internal Server Error: down`,
    });
    expect(calls()).toBe(3);
  });

  it("keeps the default retry limit when maxRetries is explicitly undefined", async () => {
    const calls = respondInOrder([() => new HttpResponse(null, { status: 503 })]);

    await expect(
      createPipeline({ name: "client", destination: memory() }).run(
        restApi({
          name: "api",
          client: { baseUrl: API, retry: { baseDelayMs: 0, maxRetries: undefined } },
          resources: ["things"],
        }),
      ),
    ).rejects.toMatchObject({ _tag: "ExtractError" });
    expect(calls()).toBe(6);
  });

  it("retries network failures", async () => {
    const calls = respondInOrder([
      () => HttpResponse.error(),
      () => HttpResponse.json([{ id: 1 }]),
    ]);

    await runOnce();

    expect(calls()).toBe(2);
  });
});

describe("response problems", () => {
  it("rejects bodies that are not JSON", async () => {
    respondInOrder([() => new HttpResponse("<html>", { status: 200 })]);

    await expect(runOnce()).rejects.toMatchObject({
      message: `Resource "things" failed: GET ${API}/things did not return valid JSON.`,
    });
  });

  it("stops a paginator that would loop forever", async () => {
    respondInOrder([() => HttpResponse.json({ items: [{ id: 1 }], next: `${API}/things` })]);

    await expect(runOnce()).rejects.toMatchObject({
      message: `Resource "things" failed: The paginator asked for ${API}/things again after ${API}/things, which would never end.`,
    });
  });
});

const runWith = (endpoint: { readonly dataPath?: string; readonly cursorPath?: string }) =>
  createPipeline({ name: "shape", destination: memory() }).run(
    restApi({
      name: "api",
      client: { baseUrl: API },
      resources: [
        {
          name: "things",
          endpoint: {
            path: "things",
            dataPath: endpoint.dataPath,
            paginator:
              endpoint.cursorPath === undefined
                ? { type: "single-page" }
                : { type: "cursor", path: endpoint.cursorPath, param: "after" },
          },
        },
      ],
    }),
  );

describe("record and pagination problems", () => {
  it("names the dataPath when records are not where it points", async () => {
    server.use(http.get(`${API}/things`, () => HttpResponse.json({ data: "nope" })));

    await expect(runWith({ dataPath: "data" })).rejects.toMatchObject({
      message: `Resource "things" failed: GET ${API}/things: The response at "data" is not an object or an array.`,
    });
  });

  it("names the cursor path when the cursor cannot be used", async () => {
    server.use(
      http.get(`${API}/things`, () => HttpResponse.json({ items: [{ id: 1 }], cursor: { a: 1 } })),
    );

    await expect(runWith({ cursorPath: "cursor" })).rejects.toMatchObject({
      message: `Resource "things" failed: GET ${API}/things: The cursor at "cursor" is not a string or number.`,
    });
  });
});

describe("configuration", () => {
  it("rejects invalid client options up front", () => {
    expect(() => restApi({ name: "a", client: { baseUrl: "/relative" }, resources: [] })).toThrow(
      'baseUrl must be an absolute URL, got "/relative".',
    );
    expect(() =>
      restApi({ name: "a", client: { baseUrl: API, requestsPerSecond: 0 }, resources: [] }),
    ).toThrow("requestsPerSecond must be a positive number, got 0.");
    expect(() =>
      restApi({ name: "a", client: { baseUrl: API, retry: { maxRetries: -1 } }, resources: [] }),
    ).toThrow("retry.maxRetries must be zero or more, got -1.");
  });

  it("spaces requests across every resource of one API when a rate is set", async () => {
    server.use(
      http.get(`${API}/things`, () => HttpResponse.json([{ id: 1 }])),
      http.get(`${API}/others`, () => HttpResponse.json([{ id: 2 }])),
    );

    const result = await createPipeline({ name: "rate", destination: memory() }).run(
      restApi({
        name: "api",
        client: { baseUrl: API, requestsPerSecond: 1000 },
        resources: ["things", "others"],
      }),
    );

    expect(result.resources.map(({ rowCount }) => rowCount)).toStrictEqual([1, 1]);
  });
});
