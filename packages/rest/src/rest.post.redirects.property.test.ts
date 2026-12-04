import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import type { Paginate } from "./pagination.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const OTHER = "https://other.example.net";

const FIRST = `${API}/search`;

const Method = Schema.Literals(["GET", "POST"]);

const RedirectStatus = Schema.Literals([301, 302, 303, 307, 308]);

const Via = Schema.Literals(["next-url", "link-header", "auto"]);

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly contentType: string | null;
  readonly body: string;
}

const record = async (seen: Array<Seen>, request: Request) => {
  seen.push({
    method: request.method,
    url: request.url,
    contentType: request.headers.get("content-type"),
    body: await request.text(),
  });
};

const pageWithLink = (via: typeof Via.Type, id: number, link: string) =>
  via === "link-header"
    ? HttpResponse.json({ items: [{ id }] }, { headers: { link: `<${link}>; rel="next"` } })
    : HttpResponse.json({ items: [{ id }], next: link });

const paginateOf = (via: typeof Via.Type): Paginate =>
  via === "next-url" ? { type: "next-url", path: "next" } : via;

const resourceOf = (method: typeof Method.Type, paginate: Paginate) => {
  const api = rest({ baseUrl: API, retry: { maxRetries: 0 } });

  return method === "POST"
    ? api.resource("things", {
        path: "search",
        method,
        body: { q: "open" },
        dataPath: "items",
        paginate,
      })
    : api.resource("things", { path: "search", dataPath: "items", paginate });
};

const outcomeOf = (run: Promise<{ readonly resources: ReadonlyArray<{ rowCount: number }> }>) =>
  run.then(
    (result) => ({ rows: result.resources[0]?.rowCount }),
    (error: unknown) =>
      error instanceof RunError
        ? { kind: error.kind, message: error.message }
        : { thrown: String(error) },
  );

const Hop = Schema.Struct({
  method: Method,
  hop: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("redirect"), status: RedirectStatus }),
    Schema.Struct({ kind: Schema.Literal("link"), via: Via }),
  ]),
  crossOrigin: Schema.Boolean,
});

describe("a hop to another origin", () => {
  it.effect.prop(
    "fails as data instead of sending a POST body there, and is followed for GETs and for redirects that drop the body",
    [Hop],
    ([{ method, hop, crossOrigin }]) =>
      Effect.promise(async () => {
        const target = `${crossOrigin ? OTHER : API}/elsewhere`;
        const atTarget: Array<Seen> = [];

        server.resetHandlers(
          http.all(FIRST, () =>
            hop.kind === "redirect"
              ? new HttpResponse(null, { status: hop.status, headers: { location: target } })
              : pageWithLink(hop.via, 1, target),
          ),
          http.all(target, async ({ request }) => {
            await record(atTarget, request);

            return HttpResponse.json({ items: [{ id: 2 }] });
          }),
        );

        const outcome = await outcomeOf(
          datatap({ destination: memory() }).run(
            resourceOf(method, hop.kind === "redirect" ? "single-page" : paginateOf(hop.via)),
          ),
        );
        const keepsBody = method === "POST" && (hop.kind === "link" || hop.status >= 307);

        const refused = keepsBody && crossOrigin;
        const refusal =
          hop.kind === "redirect"
            ? `POST ${FIRST} returned ${hop.status} with a Location on another origin, ${target}, and datatap does not send a POST body from ${API} to another origin.`
            : `POST ${FIRST}: The next-page link ${target} is on another origin, and datatap does not send a POST body from ${API} to another origin.`;

        expect({ outcome, methods: atTarget.map((seen) => seen.method) }).toStrictEqual(
          refused
            ? {
                outcome: { kind: "data", message: `Resource "things" failed: ${refusal}` },
                methods: [],
              }
            : {
                outcome: { rows: hop.kind === "redirect" ? 1 : 2 },
                methods: [keepsBody ? "POST" : "GET"],
              },
        );
      }),
    { arbitrary: { runs: 60 } },
  );
});

const AfterRedirect = Schema.Struct({
  status: RedirectStatus,
  crossOrigin: Schema.Boolean,
  via: Via,
  link: Schema.Literals(["page2", "?page=2", "/results/page2", "absolute"]),
});

describe("the page after a redirected POST", () => {
  it.effect.prop(
    "continues from the request the redirect produced: its method, its body and its URL as the base of a relative link",
    [AfterRedirect],
    ([{ status, crossOrigin, via, link }]) =>
      Effect.promise(async () => {
        const keepsBody = status >= 307;
        const finalUrl = `${crossOrigin && !keepsBody ? OTHER : API}/results/list`;
        const next = link === "absolute" ? `${new URL(finalUrl).origin}/results/page2` : link;
        const secondUrl = new URL(next, finalUrl).href;
        const seen: Array<Seen> = [];

        server.resetHandlers(
          http.all("*", async ({ request }) => {
            await record(seen, request);

            if (request.url === FIRST) {
              return new HttpResponse(null, { status, headers: { location: finalUrl } });
            }

            return request.url === finalUrl
              ? pageWithLink(via, 1, next)
              : HttpResponse.json({ items: [{ id: 2 }] });
          }),
        );

        const outcome = await outcomeOf(
          datatap({ destination: memory() }).run(resourceOf("POST", paginateOf(via))),
        );
        const body = JSON.stringify({ q: "open" });
        const sent = (url: string) =>
          keepsBody
            ? { method: "POST", url, contentType: "application/json", body }
            : { method: "GET", url, contentType: null, body: "" };

        expect({ outcome, seen }).toStrictEqual({
          outcome: { rows: 2 },
          seen: [
            { method: "POST", url: FIRST, contentType: "application/json", body },
            sent(finalUrl),
            sent(secondUrl),
          ],
        });
      }),
    { arbitrary: { runs: 80 } },
  );
});

describe("a next link back to where a redirected POST landed", () => {
  it.effect.prop(
    "fails as a loop without fetching that page again",
    [Schema.Literals([301, 302, 303]), Via],
    ([status, via]) =>
      Effect.promise(async () => {
        const finalUrl = `${API}/results/list`;
        const seen: Array<Seen> = [];

        server.resetHandlers(
          http.all("*", async ({ request }) => {
            await record(seen, request);

            return request.url === FIRST
              ? new HttpResponse(null, { status, headers: { location: finalUrl } })
              : pageWithLink(via, 1, finalUrl);
          }),
        );

        const outcome = await outcomeOf(
          datatap({ destination: memory() }).run(resourceOf("POST", paginateOf(via))),
        );

        expect({ outcome, urls: seen.map((request) => request.url) }).toStrictEqual({
          outcome: {
            kind: "data",
            message: `Resource "things" failed: The paginator asked for ${finalUrl} again after ${finalUrl}, which would never end.`,
          },
          urls: [FIRST, finalUrl],
        });
      }),
    { arbitrary: { runs: 20 } },
  );
});
