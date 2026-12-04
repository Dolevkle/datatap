import { fetchProblem, redacted } from "./client.ts";
import { readPath } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { integerParam, withParam, withUrl } from "./request.ts";
import type { PageRequest } from "./request.ts";

type NamedPaginator = "auto" | "single-page" | "link-header";

export type Paginate =
  | NamedPaginator
  | { readonly type: "next-url"; readonly path: string }
  | { readonly type: "cursor"; readonly path: string; readonly param: string }
  | {
      readonly type: "offset";
      readonly limit: number;
      readonly offsetParam?: string | undefined;
      readonly limitParam?: string | undefined;
      readonly totalPath?: string | undefined;
    }
  | {
      readonly type: "page-number";
      readonly param?: string | undefined;
      readonly start?: number | undefined;
      readonly totalPagesPath?: string | undefined;
    };

export type Paginator = Exclude<Paginate, NamedPaginator> | { readonly type: NamedPaginator };

interface Page {
  readonly request: PageRequest;
  readonly headers: Headers;
  readonly body: JsonValue;
  readonly recordCount: number;
}

type NextPage =
  | { readonly kind: "next"; readonly request: PageRequest }
  | { readonly kind: "done" }
  | { readonly kind: "invalid"; readonly message: string };

const DONE: NextPage = { kind: "done" };

const AUTO_NEXT_PATHS = ["next", "links.next", "next_page_url"];

const LINK_VALUE = /<([^>]*)>((?:[^,"]|"(?:[^"\\]|\\.)*")*)/g;

const LINK_PARAM = /;\s*([^\s=;"]+)\s*(?:=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]*)))?/g;

const QUOTED_PAIR = /\\(.)/g;

const hasNextRelation = (params: string) => {
  for (const [, name = "", quoted, token] of params.matchAll(LINK_PARAM)) {
    if (name.toLowerCase() === "rel") {
      return (quoted?.replaceAll(QUOTED_PAIR, "$1") ?? token ?? "")
        .toLowerCase()
        .split(/\s/)
        .includes("next");
    }
  }

  return false;
};

export const nextLink = (header: string | null) => {
  for (const [, target = "", params = ""] of (header ?? "").matchAll(LINK_VALUE)) {
    if (hasNextRelation(params)) {
      return target;
    }
  }

  return undefined;
};

const resolveLink = (link: string, page: Page): NextPage => {
  if (!URL.canParse(link, page.request.url)) {
    return { kind: "invalid", message: `The next-page link "${link}" is not a valid URL.` };
  }

  const url = new URL(link, page.request.url);
  const problem = fetchProblem(url);

  if (problem !== undefined) {
    return { kind: "invalid", message: `The next-page link ${problem}: ${redacted(url)}` };
  }

  return page.request.method === "POST" && url.origin !== page.request.url.origin
    ? {
        kind: "invalid",
        message: `The next-page link ${redacted(url)} is on another origin, and datatap does not send a POST body from ${page.request.url.origin} to another origin.`,
      }
    : { kind: "next", request: withUrl(page.request, url) };
};

const followUrl = (page: Page, value: JsonValue | undefined, path: string): NextPage => {
  if (value === undefined || value === null || value === "") {
    return DONE;
  }

  return typeof value === "string"
    ? resolveLink(value, page)
    : { kind: "invalid", message: `The next-page URL at "${path}" is not a string.` };
};

const followCursor = (page: Page, path: string, param: string): NextPage => {
  const value = readPath(page.body, path);

  if (value === undefined || value === null || value === "") {
    return DONE;
  }

  return typeof value === "string" || typeof value === "number"
    ? { kind: "next", request: withParam(page.request, param, value) }
    : { kind: "invalid", message: `The cursor at "${path}" is not a string or number.` };
};

const autoNext = (page: Page): NextPage => {
  const link = nextLink(page.headers.get("link"));

  if (link !== undefined) {
    return resolveLink(link, page);
  }

  for (const path of AUTO_NEXT_PATHS) {
    const value = readPath(page.body, path);

    if (typeof value === "string" && value !== "") {
      return resolveLink(value, page);
    }
  }

  return DONE;
};

const totalAt = (page: Page, path: string | undefined) => {
  const value = path === undefined ? undefined : readPath(page.body, path);

  return typeof value === "number" ? value : undefined;
};

export const estimatedTotalOf = (paginator: Paginator, page: Page) => {
  const total = paginator.type === "offset" ? totalAt(page, paginator.totalPath) : undefined;

  return total !== undefined && Number.isSafeInteger(total) && total >= 0 ? total : undefined;
};

export const firstPage = (paginator: Paginator, request: PageRequest): PageRequest => {
  if (paginator.type === "offset") {
    const offsetParam = paginator.offsetParam ?? "offset";

    return withParam(
      withParam(request, offsetParam, integerParam(request, offsetParam, 0)),
      paginator.limitParam ?? "limit",
      paginator.limit,
    );
  }

  if (paginator.type === "page-number") {
    const param = paginator.param ?? "page";

    return withParam(request, param, integerParam(request, param, paginator.start ?? 1));
  }

  return request;
};
export const nextPage = (paginator: Paginator, page: Page): NextPage => {
  switch (paginator.type) {
    case "auto": {
      return autoNext(page);
    }
    case "single-page": {
      return DONE;
    }
    case "link-header": {
      const link = nextLink(page.headers.get("link"));

      return link === undefined ? DONE : resolveLink(link, page);
    }
    case "next-url": {
      return followUrl(page, readPath(page.body, paginator.path), paginator.path);
    }
    case "cursor": {
      return followCursor(page, paginator.path, paginator.param);
    }
    case "offset": {
      const offsetParam = paginator.offsetParam ?? "offset";
      const next = integerParam(page.request, offsetParam, 0) + paginator.limit;
      const total = totalAt(page, paginator.totalPath);
      const exhausted =
        page.recordCount < paginator.limit || (total !== undefined && next >= total);

      return exhausted
        ? DONE
        : { kind: "next", request: withParam(page.request, offsetParam, next) };
    }
    case "page-number": {
      const param = paginator.param ?? "page";
      const current = integerParam(page.request, param, paginator.start ?? 1);
      const totalPages = totalAt(page, paginator.totalPagesPath);
      const exhausted =
        page.recordCount === 0 || (totalPages !== undefined && current >= totalPages);

      return exhausted
        ? DONE
        : { kind: "next", request: withParam(page.request, param, current + 1) };
    }
  }
};
