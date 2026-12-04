import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { oauth2ClientCredentials } from "./auth.ts";
import { rest } from "./rest.ts";

const API = "https://api.example.com";

const TokenUrl = Schema.Struct({
  scheme: Schema.Literals(["https://", "http://", "ftp://", "file://", "ws://"]),
  userinfo: Schema.Literals(["", "user@", "user:secret@", ":secret@"]),
});

const RESERVED = ["grant_type", "scope", "client_id", "client_secret"] as const;

const Missing = Schema.Literals(["empty", "undefined", "null", "number"]);

const valueOf = (missing: typeof Missing.Type) => {
  if (missing === "empty") {
    return "";
  }

  if (missing === "undefined") {
    return undefined;
  }

  return missing === "null" ? null : 5;
};

type Override = string | number | null | undefined | Readonly<Record<string, string>>;

const thrown = (overrides: Readonly<Record<string, Override>> = {}) => {
  try {
    rest({ baseUrl: API, auth: oauth2ClientCredentials({ ...valid, ...overrides }) });

    return "accepted";
  } catch (error) {
    return error instanceof TypeError ? error.message : `not a TypeError: ${String(error)}`;
  }
};

const valid = {
  tokenUrl: "https://auth.example.com/token",
  clientId: "id",
  clientSecret: "secret",
} as const;

describe("oauth2ClientCredentials", () => {
  it.prop(
    "keeps every option and tags it with its type",
    [
      Schema.Struct({
        clientId: Schema.String,
        clientSecret: Schema.String,
        scope: Schema.Union([Schema.Undefined, Schema.String]),
        credentials: Schema.Union([Schema.Undefined, Schema.Literals(["basic", "body"])]),
      }),
    ],
    ([options]) => {
      expect(oauth2ClientCredentials({ tokenUrl: valid.tokenUrl, ...options })).toStrictEqual({
        type: "oauth2-client-credentials",
        tokenUrl: valid.tokenUrl,
        ...options,
      });
    },
  );
});

describe("oauth2 auth options", () => {
  it.prop(
    "accept a tokenUrl exactly when fetch can send requests to it, and repeat a password only from a URL that does not parse",
    [TokenUrl],
    ([{ scheme, userinfo }]) => {
      const tokenUrl = `${scheme}${userinfo}auth.example.com/token`;
      const outcome = thrown({ tokenUrl });

      expect({
        accepted: outcome === "accepted",
        repeatsPassword: outcome.includes("secret"),
      }).toStrictEqual({
        accepted: (scheme === "https://" || scheme === "http://") && userinfo === "",
        repeatsPassword: !URL.canParse(tokenUrl) && userinfo.includes("secret"),
      });
    },
  );

  it.prop(
    "reject a relative or empty tokenUrl, naming the option",
    [Schema.Literals(["", "/token", "token", "//auth.example.com/token"])],
    ([tokenUrl]) => {
      expect(thrown({ tokenUrl })).toBe(
        `auth.tokenUrl must be an absolute URL, got "${tokenUrl}".`,
      );
    },
  );

  it.prop(
    "reject a clientId or clientSecret that is not a non-empty string, naming the option",
    [Schema.Literals(["clientId", "clientSecret"]), Missing],
    ([field, missing]) => {
      expect(thrown({ [field]: valueOf(missing) })).toBe(
        `auth.${field} must be a non-empty string.`,
      );
    },
  );

  it.prop(
    "reject a credentials mode other than basic and body",
    [Schema.Literals(["Basic", "basic ", "none", "", "header"])],
    ([credentials]) => {
      expect(thrown({ credentials })).toBe(
        `auth.credentials must be "basic" or "body", got ${JSON.stringify(credentials)}.`,
      );
    },
  );

  it.prop(
    "reject params that set a field datatap sets itself, and accept any other",
    [Schema.Literals(RESERVED), Schema.Literals(["audience", "resource", "Scope", "client"])],
    ([reserved, other]) => {
      expect({
        reserved: thrown({ params: { [reserved]: "x", [other]: "y" } }),
        other: thrown({ params: { [other]: "y" } }),
      }).toStrictEqual({
        reserved: `auth.params must not set "${reserved}", which datatap sets from the other auth options.`,
        other: "accepted",
      });
    },
  );

  it.prop(
    "accept every documented combination",
    [
      Schema.Union([Schema.Undefined, Schema.Literals(["basic", "body"])]),
      Schema.Union([Schema.Undefined, Schema.String]),
    ],
    ([credentials, scope]) => {
      expect(thrown({ credentials, scope, params: { audience: "api" } })).toBe("accepted");
    },
  );
});
