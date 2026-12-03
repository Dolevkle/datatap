import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const STATIC_BODY = { filter: { status: "open" }, sort: ["id"] } as const;

const CONFIGURED_TYPE = { "content-type": "text/plain" };

const Status = Schema.Literals([301, 302, 303, 307, 308]);

const Method = Schema.Literals(["GET", "POST"]);

const failureOf = async (run: () => Promise<object>) => {
  try {
    await run();

    return "completed";
  } catch (error) {
    return error instanceof RunError
      ? { kind: error.kind, message: error.message }
      : `not a RunError: ${String(error)}`;
  }
};

const resourceFor = (method: "GET" | "POST", options: { readonly paginate?: "single-page" }) =>
  method === "POST"
    ? rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", {
        method,
        body: STATIC_BODY,
        ...options,
      })
    : rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", options);

describe("POST redirects", () => {
  it.effect.prop(
    "turn into a GET without a body or content-type on 301, 302 and 303, and resend the method and body on 307 and 308",
    [
      Schema.Array(Status).check(Schema.isMaxLength(5)),
      Schema.Literals(["none", "client", "resource"]),
    ],
    ([statuses, configured]) =>
      Effect.promise(async () => {
        const seen: Array<{
          readonly method: string;
          readonly contentType: string | null;
          readonly body: string;
        }> = [];

        server.resetHandlers(
          http.all(`${API}/hop/:n`, async ({ request, params }) => {
            const hop = Number(params["n"]);

            seen.push({
              method: request.method,
              contentType: request.headers.get("content-type"),
              body: await request.text(),
            });

            const status = statuses[hop];

            return status === undefined
              ? HttpResponse.json([{ id: hop }])
              : new HttpResponse(null, { status, headers: { location: `/hop/${hop + 1}` } });
          }),
        );

        const result = await datatap({ destination: memory() }).run(
          rest({
            baseUrl: API,
            retry: { maxRetries: 0 },
            headers: configured === "client" ? CONFIGURED_TYPE : undefined,
          }).resource("things", {
            path: "hop/0",
            method: "POST",
            body: STATIC_BODY,
            headers: configured === "resource" ? CONFIGURED_TYPE : undefined,
            paginate: "single-page",
          }),
        );

        const expected: Array<(typeof seen)[number]> = [];
        let method = "POST";

        for (const status of [undefined, ...statuses]) {
          if (status !== undefined && method === "POST" && status <= 303) {
            method = "GET";
          }

          expected.push(
            method === "POST"
              ? {
                  method,
                  contentType: "application/json",
                  body: JSON.stringify(STATIC_BODY),
                }
              : { method, contentType: null, body: "" },
          );
        }

        expect({ seen, rows: result.resources[0]?.rowCount }).toStrictEqual({
          seen: expected,
          rows: 1,
        });
      }),
    { arbitrary: { runs: 100 } },
  );
});

describe("a configured content-type", () => {
  it.effect.prop(
    "reaches every request of a GET resource",
    [
      Schema.Literals(["client", "resource"]),
      Schema.Array(Schema.Literals([301, 302, 303, 307, 308])).check(Schema.isMaxLength(3)),
    ],
    ([configured, statuses]) =>
      Effect.promise(async () => {
        const seen: Array<string | null> = [];

        server.resetHandlers(
          http.get(`${API}/hop/:n`, ({ request, params }) => {
            const hop = Number(params["n"]);
            const status = statuses[hop];

            seen.push(request.headers.get("content-type"));

            return status === undefined
              ? HttpResponse.json([{ id: hop }])
              : new HttpResponse(null, { status, headers: { location: `/hop/${hop + 1}` } });
          }),
        );

        await datatap({ destination: memory() }).run(
          rest({
            baseUrl: API,
            retry: { maxRetries: 0 },
            headers: configured === "client" ? CONFIGURED_TYPE : undefined,
          }).resource("things", {
            path: "hop/0",
            headers: configured === "resource" ? CONFIGURED_TYPE : undefined,
            paginate: "single-page",
          }),
        );

        expect(seen).toStrictEqual(statuses.map(() => "text/plain").concat("text/plain"));
      }),
    { arbitrary: { runs: 20 } },
  );
});

describe("POST pagination loops", () => {
  it.effect.prop(
    "fail as data when the cursor comes back unchanged, and name the method",
    [Schema.Literals(["after", "start_cursor"]), Schema.Boolean],
    ([param, numeric]) =>
      Effect.promise(async () => {
        const seen: Array<unknown> = [];

        server.resetHandlers(
          http.post(`${API}/things`, async ({ request }) => {
            seen.push(await request.json());

            return HttpResponse.json({ items: [{ id: seen.length }], next: numeric ? 7 : "c" });
          }),
        );

        const outcome = await failureOf(() =>
          datatap({ destination: memory() }).run(
            rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", {
              method: "POST",
              dataPath: "items",
              paginate: { type: "cursor", path: "next", param },
            }),
          ),
        );

        expect({ outcome, seen }).toStrictEqual({
          outcome: {
            kind: "data",
            message: `Resource "things" failed: The paginator asked for POST ${API}/things with body ${JSON.stringify({ [param]: numeric ? 7 : "c" })} again after POST ${API}/things with body ${JSON.stringify({ [param]: numeric ? 7 : "c" })}, which would never end.`,
          },
          seen: [{}, { [param]: numeric ? 7 : "c" }],
        });
      }),
    { arbitrary: { runs: 20 } },
  );

  it.effect.prop(
    "fail as data when a next link repeats the same request",
    [Schema.Literals(["next-url", "link-header"])],
    ([via]) =>
      Effect.promise(async () => {
        server.resetHandlers(
          http.post(`${API}/things`, () =>
            via === "next-url"
              ? HttpResponse.json({ items: [{ id: 1 }], next: `${API}/things?p=1` })
              : HttpResponse.json(
                  { items: [{ id: 1 }] },
                  { headers: { link: `<${API}/things?p=1>; rel="next"` } },
                ),
          ),
        );

        const outcome = await failureOf(() =>
          datatap({ destination: memory() }).run(
            rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", {
              method: "POST",
              dataPath: "items",
              paginate: via === "next-url" ? { type: "next-url", path: "next" } : via,
            }),
          ),
        );

        expect(outcome).toMatchObject({ kind: "data" });
      }),
    { arbitrary: { runs: 10 } },
  );
});

describe("request errors", () => {
  it.effect.prop(
    "name the method of the request that failed",
    [
      Method,
      Schema.Literals([400, 404, 500]),
      Schema.Literals(["none", "same-method", "to-get"]),
      Schema.Literals(["status", "invalid-json"]),
    ],
    ([method, status, hop, failure]) =>
      Effect.promise(async () => {
        const redirectStatus = hop === "to-get" ? 303 : 307;
        const answer = () =>
          failure === "status"
            ? new HttpResponse("boom", { status, statusText: "Failed" })
            : new HttpResponse("not json", { status: 200 });

        server.resetHandlers(
          http.all(`${API}/things`, () =>
            hop === "none"
              ? answer()
              : new HttpResponse(null, { status: redirectStatus, headers: { location: "/final" } }),
          ),
          http.all(`${API}/final`, answer),
        );

        const outcome = await failureOf(() =>
          datatap({ destination: memory() }).run(resourceFor(method, { paginate: "single-page" })),
        );

        expect(outcome).toMatchObject({
          message:
            failure === "status"
              ? `Resource "things" failed: ${method} ${API}/things returned ${status} Failed: boom`
              : `Resource "things" failed: ${method} ${API}/things did not return valid JSON.`,
        });
      }),
    { arbitrary: { runs: 60 } },
  );
});
