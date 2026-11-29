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
