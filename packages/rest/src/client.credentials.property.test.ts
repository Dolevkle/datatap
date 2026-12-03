import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { apiKey, basic, bearer } from "./auth.ts";
import type { Auth } from "./auth.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const ORIGINS = {
  api: "https://api.example.com",
  cdn: "https://cdn.example.net",
  port: "https://api.example.com:8443",
  scheme: "http://api.example.com",
} as const;

type OriginName = keyof typeof ORIGINS;

const Hop = Schema.Struct({
  to: Schema.Literals(["api", "cdn", "port", "scheme"]),
  via: Schema.Literals([301, 302, 303, 307, 308, "next-link"]),
  keepQuery: Schema.Boolean,
});

const Scenario = Schema.Struct({
  auth: Schema.Literals([
    "none",
    "bearer",
    "empty-bearer",
    "missing-bearer",
    "basic",
    "header-key",
    "query-key",
  ]),
  configured: Schema.Struct({
    authorization: Schema.Boolean,
    cookie: Schema.Boolean,
    proxyAuthorization: Schema.Boolean,
  }),
  hops: Schema.Array(Hop).check(Schema.isMaxLength(5)),
});

type Scenario = typeof Scenario.Type;

const AUTH: Readonly<Record<Scenario["auth"], () => Auth | undefined>> = {
  none: () => undefined,
  bearer: () => bearer("bearer-secret"),
  "empty-bearer": () => bearer(""),
  "missing-bearer": () => bearer(undefined),
  basic: () => basic("user", "basic-secret"),
  "header-key": () => apiKey("x-api-key", "header-secret"),
  "query-key": () => apiKey("key", "query-secret", "query"),
};

const CONFIGURED_HEADERS = [
  ["authorization", "authorization", "Bearer configured-secret"],
  ["cookie", "cookie", "sid=configured-secret"],
  ["proxyAuthorization", "proxy-authorization", "Basic configured-secret"],
] as const;

const configuredHeaders = ({ configured }: Scenario) =>
  Object.fromEntries([
    ["x-trace", "trace-1"] as const,
    ...CONFIGURED_HEADERS.flatMap(([flag, name, value]) =>
      configured[flag] ? [[name, value] as const] : [],
    ),
  ]);

const originName = (url: URL) =>
  Object.entries(ORIGINS).find(([, origin]) => origin === url.origin)?.[0] ?? url.origin;

const observe = (request: Request) => {
  const url = new URL(request.url);

  return {
    origin: originName(url),
    authorization: request.headers.get("authorization"),
    cookie: request.headers.get("cookie"),
    proxyAuthorization: request.headers.get("proxy-authorization"),
    apiKey: request.headers.get("x-api-key"),
    queryKeys: url.searchParams.getAll("key"),
    trace: request.headers.get("x-trace"),
  };
};

const expectedAuthorization = (scenario: Scenario) => {
  if (scenario.auth === "bearer") {
    return "Bearer bearer-secret";
  }

  if (scenario.auth === "basic") {
    return `Basic ${btoa("user:basic-secret")}`;
  }

  return scenario.configured.authorization ? "Bearer configured-secret" : null;
};

const expectedRequest = (scenario: Scenario, origin: OriginName) => {
  const own = origin === "api";

  return {
    origin,
    authorization: own ? expectedAuthorization(scenario) : null,
    cookie: own && scenario.configured.cookie ? "sid=configured-secret" : null,
    proxyAuthorization:
      own && scenario.configured.proxyAuthorization ? "Basic configured-secret" : null,
    apiKey: own && scenario.auth === "header-key" ? "header-secret" : null,
    queryKeys: own && scenario.auth === "query-key" ? ["query-secret"] : [],
    trace: "trace-1",
  };
};

const respond = (scenario: Scenario, step: number, request: Request) => {
  const hop = scenario.hops[step];

  if (hop === undefined) {
    return HttpResponse.json([{ id: step }]);
  }

  const next = new URL(`/step/${step + 1}`, ORIGINS[hop.to]);

  if (hop.keepQuery) {
    next.search = new URL(request.url).search;
  }

  return hop.via === "next-link"
    ? HttpResponse.json([{ id: step }], { headers: { link: `<${next.href}>; rel="next"` } })
    : new HttpResponse(null, { status: hop.via, headers: { location: next.href } });
};

describe("credentials across origins", () => {
  it.effect.prop(
    "reach exactly the requests to the client's own origin, through any chain of redirects and next links",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const seen: Array<ReturnType<typeof observe>> = [];

        server.resetHandlers(
          ...Object.values(ORIGINS).map((origin) =>
            http.get(`${origin}/step/:step`, ({ request, params }) => {
              seen.push(observe(request));

              return respond(scenario, Number(params["step"]), request);
            }),
          ),
        );

        const result = await datatap({ destination: memory() }).run(
          rest({
            baseUrl: ORIGINS.api,
            auth: AUTH[scenario.auth](),
            headers: configuredHeaders(scenario),
            paginate: "link-header",
            retry: { maxRetries: 0 },
          }).resource("things", { path: "step/0" }),
        );

        expect({ rows: result.resources[0]?.rowCount, seen }).toStrictEqual({
          rows: scenario.hops.filter(({ via }) => via === "next-link").length + 1,
          seen: [
            expectedRequest(scenario, "api"),
            ...scenario.hops.map(({ to }) => expectedRequest(scenario, to)),
          ],
        });
      }),
    { arbitrary: { runs: 200 } },
  );
});
