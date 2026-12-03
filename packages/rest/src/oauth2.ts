import { Schema, SchemaTransformation } from "effect";

import { authorize } from "./auth.ts";
import type { Auth } from "./auth.ts";
import { failureOfResponse } from "./timing.ts";
import type { HttpFailure } from "./timing.ts";

export type ClientCredentials = Extract<Auth, { readonly type: "oauth2-client-credentials" }>;

const DECIMAL = /^\d+(\.\d+)?$/;

const VISIBLE_ASCII = /^[!-~]+$/;

const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const ExpiresIn = Schema.Union([
  NonNegative,
  Schema.String.check(Schema.isPattern(DECIMAL)).pipe(
    Schema.decodeTo(NonNegative, SchemaTransformation.numberFromString),
  ),
]);

export const TokenResponse = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String.check(Schema.isPattern(VISIBLE_ASCII)),
    expires_in: Schema.optionalKey(ExpiresIn),
  }),
);

const formEncode = (value: string) => new URLSearchParams([["", value]]).toString().slice(1);

const REDACTED = "[redacted]";

const spellingsOf = (secret: string) => [
  secret,
  JSON.stringify(secret).slice(1, -1),
  encodeURIComponent(secret),
  formEncode(secret),
];

export const redact = (text: string, secrets: ReadonlyArray<string>) =>
  secrets
    .flatMap(spellingsOf)
    .toSorted((left, right) => right.length - left.length)
    .reduce((shown, spelling) => shown.replaceAll(spelling, REDACTED), text);

export const tokenRequestOf = (auth: ClientCredentials) => {
  const form = new URLSearchParams(auth.params);
  const headers = new Headers({
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  });

  form.set("grant_type", "client_credentials");

  if (auth.scope !== undefined) {
    form.set("scope", auth.scope);
  }

  if (auth.credentials === "body") {
    form.set("client_id", auth.clientId);
    form.set("client_secret", auth.clientSecret);

    return { headers, body: form.toString() };
  }

  const url = new URL(auth.tokenUrl);

  return {
    headers: authorize(
      {
        type: "basic",
        username: formEncode(auth.clientId),
        password: formEncode(auth.clientSecret),
      },
      url.origin,
      url,
      headers,
    ).headers,
    body: form.toString(),
  };
};

export const tokenFailureOf = (status: number, headers: Headers): HttpFailure =>
  status === 400 || status === 401
    ? {
        kind: "auth" as const,
        hint: "Check clientId, clientSecret and scope of the oauth2-client-credentials auth.",
      }
    : failureOfResponse(status, headers);
