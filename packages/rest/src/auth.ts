/** How requests authenticate. Credentials are only sent to the client's own origin. */
export type Auth =
  | { readonly type: "bearer"; readonly token: string }
  | {
      readonly type: "api-key";
      readonly name: string;
      readonly value: string;
      readonly location?: "header" | "query" | undefined;
    }
  | { readonly type: "basic"; readonly username: string; readonly password: string };

const encodeBase64 = (text: string) =>
  btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCodePoint(byte)).join(""));

export const authorize = (auth: Auth | undefined, origin: string, url: URL, headers: Headers) => {
  const authorizedUrl = new URL(url);
  const authorizedHeaders = new Headers(headers);

  if (auth === undefined || authorizedUrl.origin !== origin) {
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
