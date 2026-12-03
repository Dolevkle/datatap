import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { oauth2ClientCredentials } from "./auth.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import {
  API,
  apiEndpoints,
  decodeBasic,
  issuing,
  sortedPairs,
  TOKEN_URL,
  tokenEndpoint,
  tokenNumber,
} from "./oauth2.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const Range = (minimum: number, maximum: number) =>
  Schema.Literals(Array.from({ length: maximum - minimum + 1 }, (_, offset) => minimum + offset));

const Credential = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9:+ %&=@!*'()~éü]{1,8}$/));

const Scenario = Schema.Struct({
  clientId: Credential,
  clientSecret: Credential,
  credentials: Schema.Literals(["basic", "body", "default"]),
  scope: Schema.Union([Schema.Undefined, Credential]),
  audience: Schema.Union([Schema.Undefined, Credential]),
  expiresIn: Schema.Union([Schema.Undefined, Schema.Literals([3600, "3600", 86_400.5])]),
  concurrency: Range(1, 3),
  parents: Range(1, 4),
  pages: Range(1, 3),
});

type Scenario = typeof Scenario.Type;

const authFor = (scenario: Scenario) =>
  oauth2ClientCredentials({
    tokenUrl: TOKEN_URL,
    clientId: scenario.clientId,
    clientSecret: scenario.clientSecret,
    scope: scenario.scope,
    params: scenario.audience === undefined ? undefined : { audience: scenario.audience },
    credentials: scenario.credentials === "default" ? undefined : scenario.credentials,
  });

const expectedForm = (scenario: Scenario) => {
  const form: Array<readonly [string, string]> = [["grant_type", "client_credentials"]];

  if (scenario.scope !== undefined) {
    form.push(["scope", scenario.scope]);
  }

  if (scenario.audience !== undefined) {
    form.push(["audience", scenario.audience]);
  }

  if (scenario.credentials === "body") {
    form.push(["client_id", scenario.clientId], ["client_secret", scenario.clientSecret]);
  }

  return sortedPairs(form);
};

const clientFor = (scenario: Scenario) => {
  const api = rest({
    baseUrl: API,
    auth: authFor(scenario),
    concurrency: scenario.concurrency,
    retry: { maxRetries: 0 },
  });
  const parents = api.resource("parents");
  const items = api.resource("items", {
    path: "parents/{id}/items",
    parent: parents,
    include: ["id"],
    paginate: { type: "page-number" },
  });

  return { parents, items };
};

const failureOf = async (run: () => Promise<object>) => {
  try {
    await run();

    return undefined;
  } catch (error) {
    return error instanceof RunError ? { kind: error.kind, message: error.message } : String(error);
  }
};

describe("OAuth2 client credentials", () => {
  it.effect.prop(
    "fetch one token for every request of every run of a client, sent as the credentials mode says, and put it on each API request",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(issuing(scenario.expiresIn));
        const api = apiEndpoints(scenario.parents, scenario.pages, () => true);

        server.resetHandlers(token.handler, ...api.handlers);

        const { parents, items } = clientFor(scenario);
        const tap = datatap({ destination: memory() });
        const first = await tap.run([parents, items]);
        const second = await tap.run([parents, items]);

        const [call] = token.calls;
        const rows = scenario.parents * scenario.pages;

        expect({
          tokenCalls: token.calls.length,
          form: call === undefined ? undefined : sortedPairs(call.form),
          contentType: call?.contentType,
          accept: call?.accept,
          basic: decodeBasic(call?.authorization ?? null),
          authorizations: new Set(api.calls.map(({ authorization }) => authorization)),
          rows: [first, second].map((result) => result.resources.map(({ rowCount }) => rowCount)),
        }).toStrictEqual({
          tokenCalls: 1,
          form: expectedForm(scenario),
          contentType: "application/x-www-form-urlencoded",
          accept: "application/json",
          basic:
            scenario.credentials === "body"
              ? undefined
              : [scenario.clientId, scenario.clientSecret],
          authorizations: new Set(["Bearer tok-1"]),
          rows: [
            [scenario.parents, rows],
            [scenario.parents, rows],
          ],
        });
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "fetch a fresh token for every request when expires_in is zero",
    [Range(1, 3), Range(1, 3)],
    ([parents, pages]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(issuing(0));
        const api = apiEndpoints(parents, pages, () => true);

        server.resetHandlers(token.handler, ...api.handlers);

        const client = rest({
          baseUrl: API,
          auth: oauth2ClientCredentials({ tokenUrl: TOKEN_URL, clientId: "id", clientSecret: "s" }),
          retry: { maxRetries: 0 },
        });

        await datatap({ destination: memory() }).run(
          client.resource("items", {
            path: "parents/{id}/items",
            parent: client.resource("parents"),
            paginate: { type: "page-number" },
          }),
        );

        expect({
          tokenCalls: token.calls.length,
          authorizations: api.calls.map(({ authorization }) => authorization),
        }).toStrictEqual({
          tokenCalls: 1 + parents * (pages + 1),
          authorizations: Array.from(
            { length: 1 + parents * (pages + 1) },
            (_, index) => `Bearer tok-${index + 1}`,
          ),
        });
      }),
    { arbitrary: { runs: 20 } },
  );
});

describe("a 401 from the API", () => {
  it.effect.prop(
    "makes one shared refetch and one resend per rejected request, however many requests are in flight",
    [Range(0, 6), Range(1, 3), Range(1, 4), Range(1, 3)],
    ([revokeAfter, concurrency, parents, pages]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(issuing(3600));
        const api = apiEndpoints(
          parents,
          pages,
          (authorization, requestNumber) =>
            (tokenNumber(authorization) ?? 0) >= (requestNumber > revokeAfter ? 2 : 1),
        );

        server.resetHandlers(token.handler, ...api.handlers);

        const client = rest({
          baseUrl: API,
          auth: oauth2ClientCredentials({ tokenUrl: TOKEN_URL, clientId: "id", clientSecret: "s" }),
          concurrency,
          retry: { maxRetries: 0 },
        });
        const result = await datatap({ destination: memory() }).run(
          client.resource("items", {
            path: "parents/{id}/items",
            parent: client.resource("parents"),
            paginate: { type: "page-number" },
          }),
        );

        const rejected = api.calls.filter(({ status }) => status === 401);
        const accepted = api.calls.filter(({ status }) => status === 200);

        expect({
          rows: result.resources[0]?.rowCount,
          tokenCalls: token.calls.length,
          rejectedWith: new Set(rejected.map(({ authorization }) => authorization)),
          acceptedWith: new Set(accepted.map(({ authorization }) => tokenNumber(authorization))),
          requests: api.calls.length,
        }).toStrictEqual({
          rows: parents * pages,
          tokenCalls: rejected.length === 0 ? 1 : 2,
          rejectedWith: rejected.length === 0 ? new Set() : new Set(["Bearer tok-1"]),
          acceptedWith: new Set(rejected.length === 0 ? [1] : revokeAfter === 0 ? [2] : [1, 2]),
          requests: 1 + parents * (pages + 1) + rejected.length,
        });
        expect(rejected.length).toBeLessThanOrEqual(concurrency);
        expect(rejected.length > 0).toBe(revokeAfter < 1 + parents * (pages + 1));
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "fails as auth after a single refetch when the new token is refused too",
    [Schema.Literals(["basic", "body"])],
    ([credentials]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(issuing(3600));
        const api = apiEndpoints(1, 1, () => false);

        server.resetHandlers(token.handler, ...api.handlers);

        const outcome = await failureOf(() =>
          datatap({ destination: memory() }).run(
            rest({
              baseUrl: API,
              auth: oauth2ClientCredentials({
                tokenUrl: TOKEN_URL,
                clientId: "id",
                clientSecret: "s",
                credentials,
              }),
            }).resource("parents"),
          ),
        );

        expect({
          outcome,
          tokenCalls: token.calls.length,
          requests: api.calls.map(({ authorization }) => authorization),
        }).toStrictEqual({
          outcome: {
            kind: "auth",
            message: `Resource "parents" failed: GET ${API}/parents returned 401 Unauthorized`,
          },
          tokenCalls: 2,
          requests: ["Bearer tok-1", "Bearer tok-2"],
        });
      }),
    { arbitrary: { runs: 4 } },
  );
});

const Hop = Schema.Struct({
  to: Schema.Literals(["api", "cdn"]),
  via: Schema.Literals([301, 307, "next-link"]),
});

describe("the token", () => {
  it.effect.prop(
    "goes only to requests to the API's own origin, through any chain of redirects and next links",
    [Schema.Array(Hop).check(Schema.isMaxLength(5))],
    ([hops]) =>
      Effect.promise(async () => {
        const origins = { api: API, cdn: "https://cdn.example.net" } as const;
        const token = tokenEndpoint(issuing(3600));
        const seen: Array<{ readonly origin: string; readonly authorization: string | null }> = [];

        server.resetHandlers(
          token.handler,
          http.get("*", ({ request }) => {
            const url = new URL(request.url);
            const step = Number(url.pathname.split("/").at(-1));

            seen.push({ origin: url.origin, authorization: request.headers.get("authorization") });

            const hop = hops[step];

            if (hop === undefined) {
              return HttpResponse.json([{ id: step }]);
            }

            const next = new URL(`/step/${step + 1}`, origins[hop.to]);

            return hop.via === "next-link"
              ? HttpResponse.json([{ id: step }], {
                  headers: { link: `<${next.href}>; rel="next"` },
                })
              : new HttpResponse(null, { status: hop.via, headers: { location: next.href } });
          }),
        );

        await datatap({ destination: memory() }).run(
          rest({
            baseUrl: API,
            auth: oauth2ClientCredentials({
              tokenUrl: TOKEN_URL,
              clientId: "id",
              clientSecret: "s",
            }),
            paginate: "link-header",
            retry: { maxRetries: 0 },
          }).resource("things", { path: "step/0" }),
        );

        expect({ seen, tokenCalls: token.calls.length }).toStrictEqual({
          seen: [{ origin: API, authorization: "Bearer tok-1" }, ...hops].map((hop) => {
            const origin = "to" in hop ? origins[hop.to] : API;

            return {
              origin,
              authorization: origin === API ? "Bearer tok-1" : null,
            };
          }),
          tokenCalls: 1,
        });
      }),
    { arbitrary: { runs: 100 } },
  );
});
