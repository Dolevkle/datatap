import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { apiKey, basic } from "./auth.ts";
import type { Auth } from "./auth.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { API } from "./oauth2.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const Secret = Schema.String.check(Schema.isPattern(/^Z[\w"\\%+/=.~-]{11,40}$/));

const Credential = Schema.Literals(["bearer", "header-key", "query-key", "basic"]);

const authOf = (credential: typeof Credential.Type, secret: string): Auth =>
  credential === "bearer"
    ? { type: "bearer", token: secret }
    : credential === "header-key"
      ? apiKey("x-api-key", secret)
      : credential === "query-key"
        ? apiKey("key", secret, "query")
        : basic("user", secret);

const spellingsOf = (value: string) => [
  value,
  JSON.stringify(value).slice(1, -1),
  encodeURIComponent(value),
];

describe("error messages built from server text", () => {
  it.effect.prop(
    "never contain a static credential the request carried, wherever the server echoes it",
    [
      Credential,
      Secret,
      Schema.Literals(["body", "status-text"]),
      Schema.Literals([400, 404, 500]),
    ],
    ([credential, secret, where, status]) =>
      Effect.promise(async () => {
        server.resetHandlers(
          http.get(`${API}/things`, () =>
            where === "body"
              ? new HttpResponse(`bad credential ${secret}`, { status, statusText: "Failed" })
              : new HttpResponse(null, { status, statusText: `bad credential ${secret}` }),
          ),
        );

        const message = await datatap({ destination: memory() })
          .run(
            rest({
              baseUrl: API,
              auth: authOf(credential, secret),
              retry: { maxRetries: 0 },
            }).resource("things"),
          )
          .then(
            () => "completed",
            (error: unknown) =>
              error instanceof RunError ? error.message : `not a RunError: ${String(error)}`,
          );

        expect({
          leaked: spellingsOf(secret).filter((spelling) => message.includes(spelling)),
          redacted: message.includes("bad credential [redacted]"),
        }).toStrictEqual({ leaked: [], redacted: true });
      }),
    { arbitrary: { runs: 60 } },
  );

  it.effect.prop(
    "leave the message alone when the credential is empty",
    [Schema.Literals([404, 500])],
    ([status]) =>
      Effect.promise(async () => {
        server.resetHandlers(
          http.get(`${API}/things`, () => new HttpResponse("nothing here", { status })),
        );

        const message = await datatap({ destination: memory() })
          .run(
            rest({
              baseUrl: API,
              auth: { type: "basic", username: "user", password: "" },
              retry: { maxRetries: 0 },
            }).resource("things"),
          )
          .then(
            () => "completed",
            (error: unknown) => (error instanceof RunError ? error.message : String(error)),
          );

        expect(message).toContain(": nothing here");
        expect(message).not.toContain("[redacted]");
      }),
  );
});
