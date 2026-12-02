import { describe, expect, it } from "vite-plus/test";

import { authorize } from "./auth.ts";

const origin = "https://api.example.com";
const url = new URL("https://api.example.com/items?page=1");

describe("authorize", () => {
  it("adds a bearer token", () => {
    const result = authorize({ type: "bearer", token: "t0k" }, origin, url, new Headers());

    expect(result.headers.get("authorization")).toBe("Bearer t0k");
  });

  it("adds basic credentials encoded as UTF-8 base64", () => {
    const result = authorize(
      { type: "basic", username: "zoë", password: "p" },
      origin,
      url,
      new Headers(),
    );

    expect(result.headers.get("authorization")).toBe("Basic em/Dqzpw");
  });

  it("puts an API key in a header or in the query", () => {
    const header = authorize(
      { type: "api-key", name: "x-api-key", value: "k" },
      origin,
      url,
      new Headers(),
    );
    const query = authorize(
      { type: "api-key", name: "key", value: "k", location: "query" },
      origin,
      url,
      new Headers(),
    );

    expect(header.headers.get("x-api-key")).toBe("k");
    expect(query.url.searchParams.get("key")).toBe("k");
  });

  it("never sends credentials to another origin", () => {
    const result = authorize(
      { type: "bearer", token: "t0k" },
      origin,
      new URL("https://cdn.other.com/page2"),
      new Headers(),
    );

    expect(result.headers.has("authorization")).toBe(false);
  });

  it("drops configured credential headers on another origin and keeps them on its own", () => {
    const auth = { type: "api-key", name: "x-api-key", value: "k" } as const;
    const configured = new Headers({
      authorization: "Bearer user",
      cookie: "sid=1",
      "proxy-authorization": "Basic p",
      "x-api-key": "user-key",
      "x-trace": "abc",
    });
    const headersAt = (target: string) => [
      ...authorize(auth, origin, new URL(target), configured).headers.entries(),
    ];

    expect(headersAt("https://cdn.other.com/page2")).toStrictEqual([["x-trace", "abc"]]);
    expect(headersAt("https://api.example.com/page2")).toStrictEqual([
      ["authorization", "Bearer user"],
      ["cookie", "sid=1"],
      ["proxy-authorization", "Basic p"],
      ["x-api-key", "k"],
      ["x-trace", "abc"],
    ]);
  });

  it("removes every copy of the query API key on another origin and sets one on its own", () => {
    const auth = { type: "api-key", name: "key", value: "k", location: "query" } as const;
    const urlAt = (target: string) =>
      authorize(auth, origin, new URL(target), new Headers()).url.href;

    expect(urlAt("https://cdn.other.com/page2?key=k&page=2&key=old")).toBe(
      "https://cdn.other.com/page2?page=2",
    );
    expect(urlAt("https://cdn.other.com/file?fields=id,title&sig=a~b")).toBe(
      "https://cdn.other.com/file?fields=id,title&sig=a~b",
    );
    expect(urlAt("https://api.example.com/page2?key=old&page=2&key=old")).toBe(
      "https://api.example.com/page2?key=k&page=2",
    );
  });

  it("keeps a header named like the query API key, and a query named like the header API key, on another origin", () => {
    const query = authorize(
      { type: "api-key", name: "key", value: "k", location: "query" },
      origin,
      new URL("https://cdn.other.com/page2"),
      new Headers({ key: "user" }),
    );
    const header = authorize(
      { type: "api-key", name: "x-api-key", value: "k" },
      origin,
      new URL("https://cdn.other.com/page2?x-api-key=1"),
      new Headers(),
    );

    expect(query.headers.get("key")).toBe("user");
    expect(header.url.search).toBe("?x-api-key=1");
  });

  it("leaves the original URL and headers untouched", () => {
    const headers = new Headers();

    authorize(
      { type: "api-key", name: "key", value: "k", location: "query" },
      origin,
      url,
      headers,
    );

    expect(url.searchParams.has("key")).toBe(false);
    expect([...headers.keys()]).toStrictEqual([]);
  });
});
