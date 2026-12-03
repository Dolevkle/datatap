import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import type { Paginate } from "./pagination.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const Range = (minimum: number, maximum: number) =>
  Schema.Literals(Array.from({ length: maximum - minimum + 1 }, (_, offset) => minimum + offset));

const Small = (maximum: number) => Range(1, maximum);

const StaticBody = Schema.Record(
  Schema.String.check(Schema.isPattern(/^k_[a-z]{1,4}$/)),
  Schema.Union([
    Schema.String.check(Schema.isMaxLength(6)),
    Range(-5, 9),
    Schema.Boolean,
    Schema.Null,
    Schema.Struct({ nested: Schema.Array(Range(0, 9)).check(Schema.isMaxLength(3)) }),
  ]),
).check(Schema.isMaxProperties(4));

const Start = Schema.Literals(["absent", "number", "string"]);

const Paginator = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("cursor"),
    param: Schema.Literals(["after", "start_cursor"]),
    numeric: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("offset"),
    names: Schema.Literals(["default", "from-size"]),
    limit: Small(3),
    total: Range(0, 9),
    start: Start,
    startAt: Range(0, 4),
  }),
  Schema.Struct({
    type: Schema.Literal("page-number"),
    param: Schema.Literals(["page", "pageNo"]),
    pages: Small(4),
    first: Range(0, 3),
    start: Start,
    startAt: Range(0, 3),
  }),
  Schema.Struct({
    type: Schema.Literal("next-url"),
    via: Schema.Literals(["next-url", "auto", "link-header"]),
  }),
]);

const Scenario = Schema.Struct({
  body: Schema.Union([StaticBody, Schema.Undefined]),
  params: Schema.Boolean,
  incremental: Schema.Boolean,
  paginator: Paginator,
  pages: Small(4),
});

type Scenario = typeof Scenario.Type;

interface Seen {
  readonly contentType: string | null;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly body: unknown;
}

const JsonBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

const PARAMS = { q: "x", n: 2 } as const;

const PARAM_QUERY = [
  ["q", "x"],
  ["n", "2"],
] as const;

const startOf = (kind: typeof Start.Type, value: number) => {
  if (kind === "absent") {
    return {};
  }

  return kind === "number" ? { value } : { value: String(value) };
};

const offsetNames = (names: "default" | "from-size") =>
  names === "default"
    ? { offsetParam: "offset", limitParam: "limit" }
    : { offsetParam: "from", limitParam: "size" };

const paginateOf = (scenario: Scenario): Paginate => {
  const { paginator } = scenario;

  switch (paginator.type) {
    case "cursor": {
      return { type: "cursor", path: "next", param: paginator.param };
    }
    case "offset": {
      return { type: "offset", limit: paginator.limit, ...offsetNames(paginator.names) };
    }
    case "page-number": {
      return { type: "page-number", param: paginator.param, start: paginator.first };
    }
    case "next-url": {
      return paginator.via === "next-url" ? { type: "next-url", path: "next" } : paginator.via;
    }
  }
};

const resourceBody = (scenario: Scenario): JsonObject => {
  const { paginator } = scenario;
  const base = scenario.body ?? {};

  if (paginator.type === "offset") {
    const { offsetParam } = offsetNames(paginator.names);
    const start = startOf(paginator.start, paginator.startAt);

    return "value" in start ? { ...base, [offsetParam]: start.value } : base;
  }

  if (paginator.type === "page-number") {
    const start = startOf(paginator.start, paginator.startAt);

    return "value" in start ? { ...base, [paginator.param]: start.value } : base;
  }

  return base;
};

const offsetStart = (paginator: Extract<Scenario["paginator"], { type: "offset" }>) =>
  paginator.start === "absent" ? 0 : paginator.startAt;

const pageStart = (paginator: Extract<Scenario["paginator"], { type: "page-number" }>) =>
  paginator.start === "absent" ? paginator.first : paginator.startAt;

const pageCount = (scenario: Scenario) => {
  const { paginator } = scenario;

  if (paginator.type === "offset") {
    const available = Math.max(0, paginator.total - offsetStart(paginator));

    return Math.floor(available / paginator.limit) + 1;
  }

  return paginator.type === "page-number" ? paginator.pages + 1 : scenario.pages;
};

const recordsOnPage = (scenario: Scenario, index: number) => {
  const { paginator } = scenario;

  if (paginator.type === "offset") {
    const available = Math.max(0, paginator.total - offsetStart(paginator));

    return Math.max(0, Math.min(paginator.limit, available - index * paginator.limit));
  }

  return paginator.type === "page-number" && index === paginator.pages ? 0 : 1;
};

const totalRecords = (scenario: Scenario) =>
  Array.from({ length: pageCount(scenario) }, (_, index) => recordsOnPage(scenario, index)).reduce(
    (sum, count) => sum + count,
    0,
  );

const SINCE = 0;

const expectedBody = (scenario: Scenario, index: number): JsonObject => {
  const { paginator } = scenario;
  const base: JsonObject = scenario.incremental
    ? { ...resourceBody(scenario), since: SINCE }
    : resourceBody(scenario);

  if (paginator.type === "cursor") {
    return index === 0
      ? base
      : { ...base, [paginator.param]: paginator.numeric ? index : String(index) };
  }

  if (paginator.type === "offset") {
    const { offsetParam, limitParam } = offsetNames(paginator.names);

    return {
      ...base,
      [offsetParam]: offsetStart(paginator) + index * paginator.limit,
      [limitParam]: paginator.limit,
    };
  }

  return paginator.type === "page-number"
    ? { ...base, [paginator.param]: pageStart(paginator) + index }
    : base;
};

const expectedQuery = (scenario: Scenario, index: number) => {
  const own = scenario.params ? PARAM_QUERY : [];

  return scenario.paginator.type === "next-url" && index > 0
    ? [["p", String(index)] as const, ...own]
    : own;
};

const indexOf = (scenario: Scenario, request: Request, body: JsonObject) => {
  const { paginator } = scenario;

  if (paginator.type === "cursor") {
    const value = body[paginator.param];

    return value === undefined ? 0 : Number(value);
  }

  if (paginator.type === "offset") {
    const { offsetParam } = offsetNames(paginator.names);

    return (Number(body[offsetParam]) - offsetStart(paginator)) / paginator.limit;
  }

  if (paginator.type === "page-number") {
    return Number(body[paginator.param]) - pageStart(paginator);
  }

  return Number(new URL(request.url).searchParams.get("p") ?? 0);
};

const respond = (scenario: Scenario, index: number) => {
  const { paginator } = scenario;
  const items = Array.from({ length: recordsOnPage(scenario, index) }, (_, position) => ({
    id: index * 100 + position,
  }));
  const last = index === pageCount(scenario) - 1;

  if (paginator.type === "cursor") {
    return HttpResponse.json({
      items,
      next: last ? null : paginator.numeric ? index + 1 : String(index + 1),
    });
  }

  if (paginator.type !== "next-url") {
    return HttpResponse.json({ items });
  }

  const next = new URL(`${API}/things`);

  next.searchParams.set("p", String(index + 1));

  if (scenario.params) {
    next.searchParams.set("q", "x");
    next.searchParams.set("n", "2");
  }

  if (paginator.via === "link-header") {
    return HttpResponse.json(
      { items },
      { headers: last ? {} : { link: `<${next.href}>; rel="next"` } },
    );
  }

  return HttpResponse.json({ items, next: last ? null : next.href });
};

describe("POST resources", () => {
  it.effect.prop(
    "send every page as a POST of the static body plus exactly the paginator and cursor keys, with params in the query, and store every record",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        server.resetHandlers(
          http.post(`${API}/things`, async ({ request }) => {
            const body = Schema.decodeSync(JsonBody)(await request.text());

            seen.push({
              contentType: request.headers.get("content-type"),
              query: [...new URL(request.url).searchParams],
              body: structuredClone(body),
            });

            return respond(scenario, indexOf(scenario, request, body));
          }),
        );

        const sent =
          scenario.body === undefined && Object.keys(resourceBody(scenario)).length === 0
            ? undefined
            : structuredClone(resourceBody(scenario));
        const things = rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", {
          method: "POST",
          dataPath: "items",
          body: sent,
          params: scenario.params ? PARAMS : undefined,
          cursor: scenario.incremental ? { field: "id", param: "since", start: 0 } : undefined,
          paginate: paginateOf(scenario),
        });

        Reflect.set(sent ?? {}, "late", true);

        const result = await datatap({ destination: memory() }).run(things);

        expect({ requests: seen, rows: result.resources[0]?.rowCount }).toStrictEqual({
          requests: Array.from({ length: pageCount(scenario) }, (_, index) => ({
            contentType: "application/json",
            query: expectedQuery(scenario, index),
            body: structuredClone(expectedBody(scenario, index)),
          })),
          rows: totalRecords(scenario),
        });
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});

const CursorStart = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: -1000, maximum: 1_000_000 })),
  Schema.String.check(Schema.isPattern(/^[\w .:+-]{0,12}$/)),
]);

describe("an incremental cursor without toParam", () => {
  it.effect.prop(
    "goes into a POST body as its JSON value and into a GET query as its text",
    [Schema.Literals(["GET", "POST"]), CursorStart],
    ([method, start]) =>
      Effect.promise(async () => {
        const sent: Array<unknown> = [];

        server.resetHandlers(
          http.all(`${API}/things`, async ({ request }) => {
            sent.push(
              request.method === "POST"
                ? Schema.decodeSync(JsonBody)(await request.text())["since"]
                : new URL(request.url).searchParams.get("since"),
            );

            return HttpResponse.json([]);
          }),
        );

        const api = rest({ baseUrl: API, retry: { maxRetries: 0 } });
        const cursor = { field: "id", param: "since", start } as const;

        await datatap({ destination: memory() }).run(
          method === "POST"
            ? api.resource("things", { method, cursor, paginate: "single-page" })
            : api.resource("things", { cursor, paginate: "single-page" }),
        );

        expect(sent).toStrictEqual([method === "POST" ? start : String(start)]);
      }),
    { arbitrary: { runs: 60 } },
  );
});
