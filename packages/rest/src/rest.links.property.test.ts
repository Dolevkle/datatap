import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const FIRST_PAGE = `${API}/things`;

const Scenario = Schema.Struct({
  via: Schema.Literals(["next-url", "auto", "link-header", "redirect"]),
  scheme: Schema.Literals(["https://", "http://", "//", "", "ftp://", "mailto:"]),
  host: Schema.Literals([
    "api.example.com",
    "[",
    "exa mple.com",
    "%zz",
    "[::1]",
    "a:b@cdn.example.net",
    "user@cdn.example.net",
  ]),
  path: Schema.Literals(["/p2", "/p2?x=1", "/p 2", "/p2#f"]),
});

type Scenario = typeof Scenario.Type;

const firstPage = (scenario: Scenario, link: string) => {
  if (scenario.via === "redirect") {
    return new HttpResponse(null, { status: 302, headers: { location: link } });
  }

  if (scenario.via === "link-header") {
    return HttpResponse.json(
      { items: [{ id: 1 }] },
      { headers: { link: `<${link}>; rel="next"` } },
    );
  }

  return HttpResponse.json({ items: [{ id: 1 }], next: link });
};

const refused = (message: string) => ({
  kind: "data",
  retryable: false,
  message: `Resource "things" failed: GET ${FIRST_PAGE}${message}`,
});

const problemOf = (url: URL) => {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "is not an http or https URL";
  }

  return url.username === "" && url.password === ""
    ? undefined
    : "includes a user name or password, which fetch refuses";
};

const withoutCredentials = (url: URL) => {
  const shown = new URL(url);

  shown.username = "";
  shown.password = "";

  return shown.href;
};

const expectedOutcome = (scenario: Scenario, link: string) => {
  const redirect = scenario.via === "redirect";

  if (!URL.canParse(link, FIRST_PAGE)) {
    return refused(
      redirect
        ? " returned 302 without a valid Location header."
        : `: The next-page link "${link}" is not a valid URL.`,
    );
  }

  const target = new URL(link, FIRST_PAGE);
  const problem = problemOf(target);

  if (problem !== undefined) {
    return refused(
      redirect
        ? ` returned 302 with a Location that ${problem}: ${withoutCredentials(target)}`
        : `: The next-page link ${problem}: ${withoutCredentials(target)}`,
    );
  }

  return { rows: redirect ? 1 : 2 };
};

describe("next-page links", () => {
  it.effect.prop(
    "are followed when they parse as a URL without credentials, and fail the resource as data otherwise",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const link = `${scenario.scheme}${scenario.host}${scenario.path}`;

        server.resetHandlers(
          http.get("*", ({ request }) =>
            request.url === FIRST_PAGE
              ? firstPage(scenario, link)
              : HttpResponse.json({ items: [{ id: 2 }] }),
          ),
        );

        const outcome = await datatap({ destination: memory() })
          .run(
            rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", {
              dataPath: "items",
              paginate:
                scenario.via === "next-url" || scenario.via === "redirect"
                  ? { type: "next-url", path: "next" }
                  : scenario.via,
            }),
          )
          .then(
            (result) => ({ rows: result.resources[0]?.rowCount }),
            (error: unknown) =>
              error instanceof RunError
                ? { kind: error.kind, retryable: error.retryable, message: error.message }
                : { thrown: String(error) },
          );

        expect(outcome).toStrictEqual(expectedOutcome(scenario, link));
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});
