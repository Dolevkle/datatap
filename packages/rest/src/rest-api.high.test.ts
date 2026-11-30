import { createPipeline, memory } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { restApi } from "./rest-api.ts";
import type { RestResourceOptions, ClientOptions } from "./types.ts";

listenDuringTests();

const API = "https://api.example.com";
const CDN = "https://cdn.example.net";

const load = async (client: ClientOptions, resource: RestResourceOptions) => {
  const destination = memory();
  const result = await createPipeline({ name: "audit", destination }).run(
    restApi({ name: "api", client, resources: [resource] }),
  );

  return { destination, result };
};

describe("link-header pagination", () => {
  it.each(["link-header", "auto"] as const)(
    "%s follows a next link whose query contains a comma",
    async (type) => {
      server.use(
        http.get(`${API}/products`, ({ request }) => {
          const page = new URL(request.url).searchParams.get("page") ?? "1";

          return page === "1"
            ? HttpResponse.json([{ id: 1 }], {
                headers: {
                  link: `<${API}/products?fields=id,title&page=2>; rel="next", <${API}/products?fields=id,title&page=9>; rel="last"`,
                },
              })
            : HttpResponse.json([{ id: 2 }]);
        }),
      );

      const { destination } = await load(
        { baseUrl: API, paginator: { type } },
        { name: "products", endpoint: { path: "products", params: { fields: "id,title" } } },
      );

      expect(destination.rows("products").map((row) => row["id"])).toStrictEqual([1, 2]);
    },
  );
});

describe("credentials across redirects", () => {
  it.each([
    ["api-key header", { type: "api-key", name: "x-api-key", value: "TOPSECRET" }, "x-api-key"],
    ["bearer", { type: "bearer", token: "TOPSECRET" }, "authorization"],
  ] as const)(
    "does not send the %s to another origin it is redirected to",
    async (_name, auth, header) => {
      const sentToCdn: Array<string | null> = [];

      server.use(
        http.get(`${API}/export`, () =>
          HttpResponse.text(null, { status: 302, headers: { location: `${CDN}/export.json` } }),
        ),
        http.get(`${CDN}/export.json`, ({ request }) => {
          sentToCdn.push(request.headers.get(header));

          return HttpResponse.json([{ id: 1 }]);
        }),
      );

      await load({ baseUrl: API, auth }, { name: "export" });

      expect(sentToCdn).toStrictEqual([null]);
    },
  );
});

const urlsSeenOnCdn = () => {
  const seen: Array<string> = [];

  server.use(
    http.get(`${CDN}/things`, ({ request }) => {
      seen.push(request.url);

      return HttpResponse.json([{ id: 2 }]);
    }),
  );

  return seen;
};

describe("query api key across origins", () => {
  const client: ClientOptions = {
    baseUrl: API,
    auth: { type: "api-key", location: "query", name: "key", value: "TOPSECRET" },
    retry: { baseDelayMs: 0, maxRetries: 0 },
  };

  it("is not sent to another origin when a redirect keeps the query string", async () => {
    const seen = urlsSeenOnCdn();

    server.use(
      http.get(`${API}/things`, ({ request }) =>
        HttpResponse.text(null, {
          status: 301,
          headers: { location: `${CDN}/things${new URL(request.url).search}` },
        }),
      ),
    );

    await load(client, { name: "things" });

    expect(seen).toStrictEqual([`${CDN}/things`]);
  });

  it("is not sent to another origin on a next link that echoes the query string", async () => {
    const seen = urlsSeenOnCdn();

    server.use(
      http.get(`${API}/things`, ({ request }) =>
        HttpResponse.json([{ id: 1 }], {
          headers: { link: `<${CDN}/things${new URL(request.url).search}&page=2>; rel="next"` },
        }),
      ),
    );

    await load(client, { name: "things" });

    expect(seen).toStrictEqual([`${CDN}/things?page=2`]);
  });
});

const headersSeenAfterRedirect = (target: string, names: ReadonlyArray<string>) => {
  const seen: Array<Record<string, string | null>> = [];

  server.use(
    http.get(`${API}/export`, () =>
      HttpResponse.text(null, { status: 302, headers: { location: target } }),
    ),
    http.get(target, ({ request }) => {
      seen.push(Object.fromEntries(names.map((name) => [name, request.headers.get(name)])));

      return HttpResponse.json([{ id: 1 }]);
    }),
  );

  return seen;
};

describe("user headers across redirects", () => {
  const credentialHeaders = { authorization: "Token TOPSECRET", cookie: "session=TOPSECRET" };

  it("drops authorization and cookie headers on a redirect to another origin", async () => {
    const seen = headersSeenAfterRedirect(`${CDN}/export.json`, ["authorization", "cookie"]);

    await load({ baseUrl: API, headers: credentialHeaders }, { name: "export" });

    expect(seen).toStrictEqual([{ authorization: null, cookie: null }]);
  });

  it("drops a header named like the api-key on a redirect to another origin", async () => {
    const seen = headersSeenAfterRedirect(`${CDN}/export.json`, ["x-api-key"]);

    await load(
      {
        baseUrl: API,
        auth: { type: "api-key", name: "X-Api-Key", value: "TOPSECRET" },
        headers: { "x-api-key": "TOPSECRET" },
      },
      { name: "export" },
    );

    expect(seen).toStrictEqual([{ "x-api-key": null }]);
  });

  it("keeps authorization and cookie headers on a same-origin redirect", async () => {
    const seen = headersSeenAfterRedirect(`${API}/export.json`, ["authorization", "cookie"]);

    await load(
      { baseUrl: API },
      { name: "export", endpoint: { path: "export", headers: credentialHeaders } },
    );

    expect(seen).toStrictEqual([credentialHeaders]);
  });
});
