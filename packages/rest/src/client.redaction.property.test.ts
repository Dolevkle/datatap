import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { oauth2ClientCredentials } from "./auth.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { API, TOKEN_URL, tokenEndpoint } from "./oauth2.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const Token = Schema.Union([
  Schema.String.check(Schema.isPattern(/^Z[\w"\\%+/=.~-]{11,40}$/)),
  Schema.String.check(Schema.isPattern(/^Z\w{10,30}\\$/)),
]);

const Secret = Schema.String.check(Schema.isPattern(/^Q[\w"\\%+/=:. ~-]{6,29}\w$/));

const Format = Schema.Literals(["raw", "bearer", "json", "json-inside", "form"]);

const Scenario = Schema.Struct({
  token: Token,
  secret: Secret,
  where: Schema.Literals(["api-body", "api-status", "token-status"]),
  tokenFormat: Format,
  secretFormat: Format,
  padding: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 260 })),
  status: Schema.Literals([400, 404, 500]),
});

const formatted = (format: typeof Format.Type, value: string) => {
  switch (format) {
    case "raw": {
      return value;
    }
    case "bearer": {
      return `Authorization: Bearer ${value}`;
    }
    case "json": {
      return JSON.stringify({ value });
    }
    case "json-inside": {
      return JSON.stringify({ value: `<${value}>` });
    }
    case "form": {
      return new URLSearchParams({ value }).toString();
    }
  }
};

const shown = (format: typeof Format.Type) =>
  format === "form" ? "value=[redacted]" : formatted(format, "[redacted]");

const spellingsOf = (value: string) => [
  value,
  JSON.stringify(value).slice(1, -1),
  encodeURIComponent(value),
  new URLSearchParams({ value }).toString().slice("value=".length),
];

describe("error messages built from server text", () => {
  it.effect.prop(
    "never contain the access token the request carried or the client secret, wherever the server echoes them",
    [Scenario],
    ([{ token, secret, where, tokenFormat, secretFormat, padding, status }]) =>
      Effect.promise(async () => {
        const echo = (carried: string) =>
          `${".".repeat(padding)}${formatted(tokenFormat, carried)} ${formatted(secretFormat, secret)}`;
        const tokens = tokenEndpoint(() =>
          where === "token-status"
            ? new HttpResponse(null, { status, statusText: echo("no token yet") })
            : HttpResponse.json({ access_token: token }),
        );

        server.resetHandlers(
          tokens.handler,
          http.get(`${API}/things`, ({ request }) => {
            const carried = (request.headers.get("authorization") ?? "").slice("Bearer ".length);

            return where === "api-body"
              ? new HttpResponse(echo(carried), { status, statusText: "Failed" })
              : new HttpResponse(null, { status, statusText: echo(carried) });
          }),
        );

        const message = await datatap({ destination: memory() })
          .run(
            rest({
              baseUrl: API,
              auth: oauth2ClientCredentials({
                tokenUrl: TOKEN_URL,
                clientId: "client",
                clientSecret: secret,
              }),
              retry: { maxRetries: 0 },
            }).resource("things"),
          )
          .then(
            () => "completed",
            (error: unknown) =>
              error instanceof RunError ? error.message : `not a RunError: ${String(error)}`,
          );
        const leaked = [...spellingsOf(token), ...spellingsOf(secret)].filter((spelling) =>
          message.includes(spelling),
        );
        const shownEcho = `${".".repeat(padding)}${where === "token-status" ? formatted(tokenFormat, "no token yet") : shown(tokenFormat)} ${shown(secretFormat)}`;
        const expected =
          where === "token-status"
            ? `POST ${TOKEN_URL} returned ${status} ${shownEcho}`
            : `GET ${API}/things returned ${status} ${where === "api-body" ? `Failed: ${shownEcho.slice(0, 200)}` : shownEcho}`;

        expect({ leaked, message }).toStrictEqual({
          leaked: [],
          message: `Resource "things" failed: ${expected}`,
        });
      }),
    { arbitrary: { runs: 110 } },
  );
});
