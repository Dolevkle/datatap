export type Auth =
  | { readonly type: "bearer"; readonly token: string }
  | {
      readonly type: "api-key";
      readonly name: string;
      readonly value: string;
      readonly location?: "header" | "query" | undefined;
    }
  | { readonly type: "basic"; readonly username: string; readonly password: string }
  | {
      readonly type: "oauth2-client-credentials";
      readonly tokenUrl: string;
      readonly clientId: string;
      readonly clientSecret: string;
      readonly scope?: string | undefined;
      readonly params?: Readonly<Record<string, string>> | undefined;
      readonly credentials?: "basic" | "body" | undefined;
    };

type RequestAuth = Exclude<Auth, { readonly type: "oauth2-client-credentials" }>;

export const bearer = (token: string | undefined): Auth | undefined =>
  token === undefined || token === "" ? undefined : { type: "bearer", token };

export const basic = (username: string, password: string): Auth => ({
  type: "basic",
  username,
  password,
});

export const apiKey = (
  name: string,
  value: string,
  location: "header" | "query" = "header",
): Auth => ({ type: "api-key", name, value, location });

export const oauth2ClientCredentials = (
  options: Omit<Extract<Auth, { readonly type: "oauth2-client-credentials" }>, "type">,
): Auth => ({ type: "oauth2-client-credentials", ...options });

const encodeBase64 = (text: string) =>
  btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCodePoint(byte)).join(""));

const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

const credentialHeadersOf = (auth: RequestAuth | undefined) =>
  auth?.type === "api-key" && auth.location !== "query"
    ? [...CREDENTIAL_HEADERS, auth.name]
    : CREDENTIAL_HEADERS;

export const authorize = (
  auth: RequestAuth | undefined,
  origin: string,
  url: URL,
  configuredHeaders: Headers,
) => {
  const authorizedUrl = new URL(url);
  const authorizedHeaders = new Headers(configuredHeaders);

  if (authorizedUrl.origin !== origin) {
    for (const name of credentialHeadersOf(auth)) {
      authorizedHeaders.delete(name);
    }

    if (
      auth?.type === "api-key" &&
      auth.location === "query" &&
      authorizedUrl.searchParams.has(auth.name)
    ) {
      authorizedUrl.searchParams.delete(auth.name);
    }

    return { url: authorizedUrl, headers: authorizedHeaders };
  }

  if (auth === undefined) {
    return { url: authorizedUrl, headers: authorizedHeaders };
  }

  if (auth.type === "bearer") {
    authorizedHeaders.set("authorization", `Bearer ${auth.token}`);
  } else if (auth.type === "basic") {
    authorizedHeaders.set(
      "authorization",
      `Basic ${encodeBase64(`${auth.username}:${auth.password}`)}`,
    );
  } else if (auth.location === "query") {
    authorizedUrl.searchParams.set(auth.name, auth.value);
  } else {
    authorizedHeaders.set(auth.name, auth.value);
  }

  return { url: authorizedUrl, headers: authorizedHeaders };
};
