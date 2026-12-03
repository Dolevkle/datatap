import type { JsonObject } from "./json.ts";

export type PageRequest =
  | { readonly method: "GET"; readonly url: URL }
  | { readonly method: "POST"; readonly url: URL; readonly body: JsonObject };

export const withParam = (
  request: PageRequest,
  name: string,
  value: string | number,
): PageRequest => {
  if (request.method === "POST") {
    return { ...request, body: { ...request.body, [name]: value } };
  }

  const url = new URL(request.url);

  url.searchParams.set(name, String(value));

  return { ...request, url };
};

export const integerParam = (request: PageRequest, name: string, fallback: number) => {
  const raw = request.method === "POST" ? request.body[name] : request.url.searchParams.get(name);
  const value = typeof raw === "number" || typeof raw === "string" ? Number(raw) : Number.NaN;

  return Number.isSafeInteger(value) ? value : fallback;
};

export const withUrl = (request: PageRequest, url: URL): PageRequest => ({ ...request, url });

export const describeRequest = (request: PageRequest) =>
  request.method === "POST"
    ? `POST ${request.url.href} with body ${JSON.stringify(request.body)}`
    : request.url.href;

export const followRedirect = (request: PageRequest, status: number, url: URL): PageRequest =>
  status >= 307 ? withUrl(request, url) : { method: "GET", url };
