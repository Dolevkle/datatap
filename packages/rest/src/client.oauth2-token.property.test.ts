import { datatap, memory, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { HttpResponse } from "msw/http";

import { oauth2ClientCredentials } from "./auth.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { API, apiEndpoints, TOKEN_URL, tokenEndpoint } from "./oauth2.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const SECRET = "hunter2-secret";

const MAX_RETRIES = 2;

const runOnce = async (credentials: "basic" | "body") => {
  const outcome = await datatap({ destination: memory() })
    .run(
      rest({
        baseUrl: API,
        auth: oauth2ClientCredentials({
          tokenUrl: TOKEN_URL,
          clientId: "client",
          clientSecret: SECRET,
          credentials,
        }),
        retry: { maxRetries: MAX_RETRIES, baseDelayMs: 0, maxDelayMs: 1 },
      }).resource("parents"),
    )
    .then(
      (result) => ({ rows: result.resources[0]?.rowCount }),
      (error: unknown) =>
        error instanceof RunError
          ? {
              kind: error.kind,
              retryable: error.retryable,
              hint: error.hint,
              message: error.message,
            }
          : { thrown: String(error) },
    );

  return outcome;
};

const CREDENTIALS_HINT =
  "Check clientId, clientSecret and scope of the oauth2-client-credentials auth.";

const SCOPES_HINT =
  "The credentials were accepted but lack access to this endpoint. Check their scopes.";

const RATE_LIMIT_HINT = "Lower requestsPerSecond, raise retry.maxRetries, or run less often.";

const FAILURES = {
  400: { kind: "auth", retryable: false, retried: false, hint: CREDENTIALS_HINT },
  401: { kind: "auth", retryable: false, retried: false, hint: CREDENTIALS_HINT },
  403: { kind: "auth", retryable: false, retried: false, hint: SCOPES_HINT },
  404: { kind: "data", retryable: false, retried: false, hint: undefined },
  408: { kind: "transient", retryable: true, retried: true, hint: undefined },
  429: { kind: "rate-limit", retryable: true, retried: true, hint: RATE_LIMIT_HINT },
  500: { kind: "transient", retryable: true, retried: true, hint: undefined },
  503: { kind: "transient", retryable: true, retried: true, hint: undefined },
} as const;

const STATUSES = [400, 401, 403, 404, 408, 429, 500, 503] as const;

describe("a failing token endpoint", () => {
  it.effect.prop(
    "fails the resource with the kind of the status, retries only what can recover, and never repeats the secret",
    [Schema.Literals(STATUSES), Schema.Literals(["basic", "body"])],
    ([status, credentials]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(async (calls) => {
          const call = calls.at(-1);

          return new HttpResponse(
            `${JSON.stringify(call?.form)} ${call?.authorization ?? ""} ${SECRET}`,
            { status, statusText: "Nope" },
          );
        });
        const api = apiEndpoints(1, 1, () => true);

        server.resetHandlers(token.handler, ...api.handlers);

        const outcome = await runOnce(credentials);
        const expected = FAILURES[status];

        expect(outcome).toStrictEqual({
          kind: expected.kind,
          retryable: expected.retryable,
          hint: expected.hint,
          message: `Resource "parents" failed: POST ${TOKEN_URL} returned ${status} Nope`,
        });
        expect({ tokenCalls: token.calls.length, apiCalls: api.calls.length }).toStrictEqual({
          tokenCalls: expected.retried ? MAX_RETRIES + 1 : 1,
          apiCalls: 0,
        });
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "fails as data when it redirects, without following the redirect",
    [Schema.Literals([300, 301, 302, 303, 307, 308, 399])],
    ([status]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(
          () => new HttpResponse(null, { status, headers: { location: `${API}/elsewhere` } }),
        );
        const api = apiEndpoints(1, 1, () => true);

        server.resetHandlers(token.handler, ...api.handlers);

        expect(await runOnce("basic")).toMatchObject({
          kind: "data",
          message: `Resource "parents" failed: POST ${TOKEN_URL} returned ${status}, but a token endpoint must not redirect.`,
        });
        expect({ tokenCalls: token.calls.length, apiCalls: api.calls.length }).toStrictEqual({
          tokenCalls: 1,
          apiCalls: 0,
        });
      }),
    { arbitrary: { runs: 5 } },
  );
});

const MALFORMED = {
  "not json": "not json",
  empty: "",
  "empty object": "{}",
  array: "[]",
  "no token": '{"token_type":"Bearer"}',
  "empty token": '{"access_token":""}',
  "numeric token": '{"access_token":5}',
  "null token": '{"access_token":null}',
  "space in token": '{"access_token":"a b"}',
  "non-ascii token": '{"access_token":"tök"}',
  "control character in token": String.raw`{"access_token":"a\nb"}`,
  "negative expiry": '{"access_token":"SECRET-TOKEN","expires_in":-1}',
  "text expiry": '{"access_token":"SECRET-TOKEN","expires_in":"soon"}',
  "null expiry": '{"access_token":"SECRET-TOKEN","expires_in":null}',
  "negative text expiry": '{"access_token":"SECRET-TOKEN","expires_in":"-5"}',
  "blank expiry": '{"access_token":"SECRET-TOKEN","expires_in":""}',
  "padded expiry": '{"access_token":"SECRET-TOKEN","expires_in":" 5"}',
  "boolean expiry": '{"access_token":"SECRET-TOKEN","expires_in":true}',
  "infinite expiry": '{"access_token":"SECRET-TOKEN","expires_in":1e999}',
} as const;

const WELL_FORMED = {
  bare: '{"access_token":"tok.1_~+/="}',
  number: '{"access_token":"tok.1_~+/=","expires_in":3600}',
  text: '{"access_token":"tok.1_~+/=","expires_in":"3600"}',
  fraction: '{"access_token":"tok.1_~+/=","expires_in":3600.5}',
  "text fraction": '{"access_token":"tok.1_~+/=","expires_in":"3600.5"}',
  zero: '{"access_token":"tok.1_~+/=","expires_in":0}',
  extra: '{"access_token":"tok.1_~+/=","token_type":"bearer","scope":"a b","expires_in":60}',
} as const;

describe("a token response", () => {
  it.effect.prop(
    "that is not JSON with a visible-ASCII access_token and a non-negative expires_in fails as data without repeating the token or the secret",
    [Schema.Literals(Object.values(MALFORMED))],
    ([text]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(() => new HttpResponse(text, { status: 200 }));
        const api = apiEndpoints(1, 1, () => true);

        server.resetHandlers(token.handler, ...api.handlers);

        const outcome = await runOnce("basic");

        expect(outcome).toStrictEqual({
          kind: "data",
          retryable: false,
          hint: undefined,
          message: `Resource "parents" failed: POST ${TOKEN_URL} did not return a JSON object with an access_token of visible ASCII characters and an optional non-negative expires_in.`,
        });
        expect({ tokenCalls: token.calls.length, apiCalls: api.calls.length }).toStrictEqual({
          tokenCalls: 1,
          apiCalls: 0,
        });
      }),
    { arbitrary: { runs: 40 } },
  );
});

describe("a well-formed token response", () => {
  it.effect.prop(
    "is accepted whatever extra fields it has, and its token goes on the API request",
    [Schema.Literals(Object.values(WELL_FORMED))],
    ([text]) =>
      Effect.promise(async () => {
        const token = tokenEndpoint(() => new HttpResponse(text, { status: 200 }));
        const api = apiEndpoints(1, 1, () => true);

        server.resetHandlers(token.handler, ...api.handlers);

        expect({ outcome: await runOnce("basic"), calls: api.calls }).toStrictEqual({
          outcome: { rows: 1 },
          calls: [{ path: "/parents", authorization: "Bearer tok.1_~+/=", status: 200 }],
        });
      }),
    { arbitrary: { runs: 20 } },
  );
});
