import { describe, expect, it } from "vite-plus/test";

import type { JsonValue } from "./json.ts";
import { estimatedTotalOf, firstPage, nextLink, nextPage } from "./pagination.ts";
import type { PageRequest } from "./request.ts";

type Page = Parameters<typeof nextPage>[1];

const base = new URL("https://api.example.com/items?sort=asc");

const get = (url: URL): PageRequest => ({ method: "GET", url });

const page = (options: {
  readonly url?: URL;
  readonly body?: JsonValue;
  readonly recordCount?: number;
  readonly link?: string;
}): Page => ({
  request: get(options.url ?? base),
  headers: new Headers(options.link === undefined ? {} : { link: options.link }),
  body: options.body ?? [],
  recordCount: options.recordCount ?? 0,
});

const nextHref = (result: ReturnType<typeof nextPage>) =>
  result.kind === "next" ? result.request.url.href : result.kind;

describe("nextLink", () => {
  it("finds the rel=next target among several links", () => {
    expect(
      nextLink('<https://a.com/?page=1>; rel="prev", <https://a.com/?page=3>; rel="next last"'),
    ).toBe("https://a.com/?page=3");
  });

  it("keeps commas inside a link target", () => {
    expect(
      nextLink(
        '<https://a.com/?fields=id,title&page=2>; rel="next", <https://a.com/?fields=id,title&page=9>; rel="last"',
      ),
    ).toBe("https://a.com/?fields=id,title&page=2");
  });

  it("keeps commas inside quoted parameters", () => {
    expect(
      nextLink(
        String.raw`<https://a.com/?page=1>; title="a, \"b, c"; rel="prev", <https://a.com/?page=2>; rel=next`,
      ),
    ).toBe("https://a.com/?page=2");
  });

  it("reads an escaped quote inside a quoted parameter as part of the value", () => {
    expect(
      nextLink(
        String.raw`<https://a.com/p1>; title="say \", <https://a.com/evil>; rel=next, x=\""; rel="prev"`,
      ),
    ).toBeUndefined();
  });

  it("matches the relation type case-insensitively", () => {
    expect(nextLink('<https://a.com/?page=2>; rel="Next"')).toBe("https://a.com/?page=2");
    expect(nextLink("<https://a.com/?page=2>; REL=NEXT")).toBe("https://a.com/?page=2");
  });

  it("reads only the parameter named rel, not rel= inside other parameters", () => {
    expect(
      [
        '<https://a.com/last>; title="go to rel=next page"; rel="prev"',
        '<https://a.com/p3>; data-rel="next"; rel="prev"',
        String.raw`<https://a.com/p4>; title="say "rel=next"; ok"; rel=prev`,
        '<https://a.com/p5>; title="rel=prev"; rel="last next"',
      ].map(nextLink),
    ).toStrictEqual([undefined, undefined, undefined, "https://a.com/p5"]);
  });

  it("returns undefined without a next link", () => {
    expect(nextLink('<https://a.com/?page=1>; rel="prev"')).toBeUndefined();
    expect(nextLink(null)).toBeUndefined();
    expect(nextLink("<https://a.com/?page=2>; title=next")).toBeUndefined();
  });
});

describe("firstPage", () => {
  it("adds offset and limit parameters, keeping an offset already in the URL", () => {
    expect(firstPage({ type: "offset", limit: 50 }, get(base)).url.search).toBe(
      "?sort=asc&offset=0&limit=50",
    );
    expect(
      firstPage(
        { type: "offset", limit: 10, offsetParam: "skip", limitParam: "take" },
        get(new URL("https://api.example.com/items?skip=20")),
      ).url.search,
    ).toBe("?skip=20&take=10");
  });

  it("starts page numbers at 1 or at the configured start", () => {
    expect(firstPage({ type: "page-number" }, get(base)).url.search).toBe("?sort=asc&page=1");
    expect(firstPage({ type: "page-number", param: "p", start: 0 }, get(base)).url.search).toBe(
      "?sort=asc&p=0",
    );
  });

  it("leaves the URL alone for other paginators", () => {
    expect(firstPage({ type: "cursor", path: "next", param: "c" }, get(base)).url.href).toBe(
      base.href,
    );
  });
});

describe("nextPage", () => {
  it("follows Link headers, resolving relative targets", () => {
    expect(
      nextHref(nextPage({ type: "link-header" }, page({ link: '</items?page=2>; rel="next"' }))),
    ).toBe("https://api.example.com/items?page=2");
    expect(nextPage({ type: "link-header" }, page({})).kind).toBe("done");
  });

  it("follows a next URL in the body", () => {
    const paginator = { type: "next-url", path: "paging.next" } as const;

    expect(nextHref(nextPage(paginator, page({ body: { paging: { next: "?cursor=2" } } })))).toBe(
      "https://api.example.com/items?cursor=2",
    );
    expect(nextPage(paginator, page({ body: { paging: { next: null } } })).kind).toBe("done");
    expect(nextPage(paginator, page({ body: { paging: { next: 5 } } }))).toStrictEqual({
      kind: "invalid",
      message: 'The next-page URL at "paging.next" is not a string.',
    });
  });

  it("sends a cursor from the body as a query parameter", () => {
    const paginator = { type: "cursor", path: "meta.cursor", param: "after" } as const;

    expect(nextHref(nextPage(paginator, page({ body: { meta: { cursor: "c2" } } })))).toBe(
      "https://api.example.com/items?sort=asc&after=c2",
    );
    expect(nextHref(nextPage(paginator, page({ body: { meta: { cursor: 7 } } })))).toBe(
      "https://api.example.com/items?sort=asc&after=7",
    );
    expect(nextPage(paginator, page({ body: { meta: { cursor: "" } } })).kind).toBe("done");
    expect(nextPage(paginator, page({ body: { meta: { cursor: true } } })).kind).toBe("invalid");
  });

  it("advances offsets until a short page or the total", () => {
    const paginator = { type: "offset", limit: 2, totalPath: "total" } as const;
    const url = new URL("https://api.example.com/items?offset=2&limit=2");

    expect(nextHref(nextPage(paginator, page({ url, recordCount: 2, body: { total: 10 } })))).toBe(
      "https://api.example.com/items?offset=4&limit=2",
    );
    expect(nextPage(paginator, page({ url, recordCount: 1, body: { total: 10 } })).kind).toBe(
      "done",
    );
    expect(nextPage(paginator, page({ url, recordCount: 2, body: { total: 4 } })).kind).toBe(
      "done",
    );
    expect(nextPage(paginator, page({ url, recordCount: 2, body: { total: "3" } })).kind).toBe(
      "next",
    );
  });

  it.each([
    [{ type: "page-number" }, "https://api.example.com/items?page=2"],
    [{ type: "page-number", start: 5, param: "p" }, "https://api.example.com/items?p=6"],
  ] as const)(
    "counts page numbers from the start when the URL has none, for %j",
    (paginator, expected) => {
      expect(
        nextHref(
          nextPage(
            paginator,
            page({ url: new URL("https://api.example.com/items"), recordCount: 1 }),
          ),
        ),
      ).toBe(expected);
    },
  );

  it("advances page numbers until an empty page or the last page", () => {
    const paginator = { type: "page-number", totalPagesPath: "pages" } as const;
    const url = new URL("https://api.example.com/items?page=2");

    expect(nextHref(nextPage(paginator, page({ url, recordCount: 5, body: { pages: 3 } })))).toBe(
      "https://api.example.com/items?page=3",
    );
    expect(nextPage(paginator, page({ url, recordCount: 0 })).kind).toBe("done");
    expect(nextPage(paginator, page({ url, recordCount: 5, body: { pages: 2 } })).kind).toBe(
      "done",
    );
  });

  it("detects Link headers and common body fields in auto mode", () => {
    expect(
      nextHref(
        nextPage({ type: "auto" }, page({ link: '<https://api.example.com/p2>; rel="next"' })),
      ),
    ).toBe("https://api.example.com/p2");
    expect(nextHref(nextPage({ type: "auto" }, page({ body: { links: { next: "/p3" } } })))).toBe(
      "https://api.example.com/p3",
    );
    expect(nextPage({ type: "auto" }, page({ body: { next: null } })).kind).toBe("done");
  });

  it.each([
    ["next-url", { type: "next-url", path: "paging.next" }, { paging: {} }],
    ["next-url", { type: "next-url", path: "paging.next" }, { paging: { next: "" } }],
    ["cursor", { type: "cursor", path: "meta.cursor", param: "after" }, { meta: {} }],
    ["cursor", { type: "cursor", path: "meta.cursor", param: "after" }, { meta: { cursor: null } }],
    ["auto", { type: "auto" }, { next: "" }],
  ] as const)("stops %s pagination on a last page shaped like %j", (_name, paginator, body) => {
    expect(nextPage(paginator, page({ body })).kind).toBe("done");
  });

  it("stops after one page in single-page mode", () => {
    expect(nextPage({ type: "single-page" }, page({ link: '</p2>; rel="next"' })).kind).toBe(
      "done",
    );
  });
});

describe("estimatedTotalOf", () => {
  const offset = { type: "offset", limit: 2, totalPath: "total" } as const;

  it.each([
    [{ total: 3 }, 3],
    [{ total: 0 }, 0],
    [{ total: -1 }, undefined],
    [{ total: 2.5 }, undefined],
    [{ total: "3" }, undefined],
  ])("reads %j as an estimated total of %s", (body, expected) => {
    expect(estimatedTotalOf(offset, page({ body }))).toBe(expected);
  });

  it("estimates no total for paginators other than offset", () => {
    expect(
      estimatedTotalOf(
        { type: "page-number", totalPagesPath: "total" },
        page({ body: { total: 3 } }),
      ),
    ).toBeUndefined();
  });
});
