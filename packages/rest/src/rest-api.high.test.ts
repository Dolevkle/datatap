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
