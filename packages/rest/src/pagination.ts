import { readPath } from "./json.ts";
import type { JsonValue } from "./json.ts";

export type Paginator =
  | { readonly type: "auto" }
  | { readonly type: "single-page" }
  | { readonly type: "link-header" }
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

export interface Page {
  readonly url: URL;
  readonly headers: Headers;
  readonly body: JsonValue;
  readonly recordCount: number;
}

type NextPage =
  | { readonly kind: "next"; readonly url: URL }
  | { readonly kind: "done" }
  | { readonly kind: "invalid"; readonly message: string };

const DONE: NextPage = { kind: "done" };

const AUTO_NEXT_PATHS = ["next", "links.next", "next_page_url"];

const LINK_PART = /<([^>]*)>(.*)/;

const LINK_PARAM = /;\s*([^\s=;"]+)\s*(?:=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]*)))?/g;

const QUOTED_PAIR = /\\(.)/g;

const withParam = (url: URL, name: string, value: string | number) => {
  const next = new URL(url);

  next.searchParams.set(name, String(value));

  return next;
};

const integerParam = (url: URL, name: string, fallback: number) => {
  const value = Number(url.searchParams.get(name) ?? Number.NaN);

  return Number.isSafeInteger(value) ? value : fallback;
};

const linkValues = (header: string) => {
  const values: Array<string> = [];
  let start = 0;
  let inTarget = false;
  let inQuote = false;

  for (let index = 0; index < header.length; index += 1) {
    const char = header[index];

    if (inQuote) {
      if (char === "\\") {
        index += 1;
      } else if (char === '"') {
        inQuote = false;
      }
    } else if (inTarget) {
      inTarget = char !== ">";
    } else if (char === "<") {
      inTarget = true;
    } else if (char === '"') {
      inQuote = true;
    } else if (char === ",") {
      values.push(header.slice(start, index));
      start = index + 1;
    }
  }

  values.push(header.slice(start));

  return values;
};

const relationsOf = (params: string) => {
  for (const [, name = "", quoted, token] of params.matchAll(LINK_PARAM)) {
    if (name.toLowerCase() === "rel") {
      return (quoted?.replaceAll(QUOTED_PAIR, "$1") ?? token ?? "").toLowerCase().split(/\s+/);
    }
  }

  return [];
};

export const nextLink = (header: string | null) => {
  for (const value of header === null ? [] : linkValues(header)) {
    const [, target, params = ""] = LINK_PART.exec(value) ?? [];
    const rels = relationsOf(params);

    if (target !== undefined && rels.includes("next")) {
      return target;
    }
  }

  return undefined;
};

const resolveLink = (link: string, page: Page): NextPage =>
  URL.canParse(link, page.url)
    ? { kind: "next", url: new URL(link, page.url) }
    : { kind: "invalid", message: `The next-page link "${link}" is not a valid URL.` };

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
    ? { kind: "next", url: withParam(page.url, param, value) }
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

export const firstPage = (paginator: Paginator, url: URL) => {
  if (paginator.type === "offset") {
    const offsetParam = paginator.offsetParam ?? "offset";

    return withParam(
      withParam(url, offsetParam, integerParam(url, offsetParam, 0)),
      paginator.limitParam ?? "limit",
      paginator.limit,
    );
  }

  if (paginator.type === "page-number") {
    const param = paginator.param ?? "page";

    return withParam(url, param, integerParam(url, param, paginator.start ?? 1));
  }

  return new URL(url);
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
      const next = integerParam(page.url, offsetParam, 0) + paginator.limit;
      const total = totalAt(page, paginator.totalPath);
      const exhausted =
        page.recordCount < paginator.limit || (total !== undefined && next >= total);

      return exhausted ? DONE : { kind: "next", url: withParam(page.url, offsetParam, next) };
    }
    case "page-number": {
      const param = paginator.param ?? "page";
      const current = integerParam(page.url, param, paginator.start ?? 1);
      const totalPages = totalAt(page, paginator.totalPagesPath);
      const exhausted =
        page.recordCount === 0 || (totalPages !== undefined && current >= totalPages);

      return exhausted ? DONE : { kind: "next", url: withParam(page.url, param, current + 1) };
    }
  }
};
