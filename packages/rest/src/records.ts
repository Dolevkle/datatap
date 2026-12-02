import type { IncrementalValue } from "@datatap/core";
import { Effect, Option, Stream } from "effect";

import { RestClient } from "./client.ts";
import { PaginationError, ResponseError } from "./errors.ts";
import { selectRecords } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { estimatedTotalOf, firstPage, nextPage } from "./pagination.ts";
import type { Paginator } from "./pagination.ts";
import type { ResourcePlan } from "./plan.ts";
import type { ClientOptions } from "./types.ts";

const LEADING_SLASHES = /^\/+/;

export interface ResolvedEndpoint {
  readonly url: URL;
  readonly headers: Headers;
  readonly dataPath: string | undefined;
  readonly paginator: Paginator;
}

export const resolveEndpoint = (
  client: ClientOptions,
  { resource, endpoint }: ResourcePlan,
  path: string,
  lastValue: IncrementalValue | undefined,
): ResolvedEndpoint => {
  const base = client.baseUrl.endsWith("/") ? client.baseUrl : `${client.baseUrl}/`;
  const url = new URL(path.replace(LEADING_SLASHES, ""), base);
  const { incremental } = resource;

  for (const [name, value] of Object.entries(endpoint.params ?? {})) {
    url.searchParams.set(name, String(value));
  }

  if (incremental !== undefined && lastValue !== undefined) {
    url.searchParams.set(
      incremental.param,
      incremental.toParam === undefined ? String(lastValue) : incremental.toParam(lastValue),
    );
  }

  return {
    url,
    headers: new Headers({ accept: "application/json", ...client.headers, ...endpoint.headers }),
    dataPath: endpoint.dataPath,
    paginator: endpoint.paginator ?? client.paginator ?? { type: "auto" },
  };
};

export interface RecordPage {
  readonly records: ReadonlyArray<JsonObject>;
  readonly url: URL;
}

export const streamPages = (
  endpoint: ResolvedEndpoint,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
) =>
  Stream.suspend(() => {
    const visited = new Set<string>();

    const fetchPage = Effect.fnUntraced(function* (url: URL) {
      const client = yield* RestClient;

      visited.add(url.href);

      const response = yield* client.get({ url, headers: endpoint.headers, signal });
      const selection = selectRecords(response.body, endpoint.dataPath);

      if (selection.kind === "invalid") {
        return yield* new ResponseError({
          url: url.href,
          message: `GET ${url.href}: ${selection.message}`,
          cause: response.body,
        });
      }

      const page = {
        url,
        headers: response.headers,
        body: response.body,
        recordCount: selection.records.length,
      };
      const next = nextPage(endpoint.paginator, page);
      const estimatedTotal = estimatedTotalOf(endpoint.paginator, page);

      if (estimatedTotal !== undefined) {
        setEstimatedTotal?.(estimatedTotal);
      }

      if (next.kind === "invalid") {
        return yield* new PaginationError({
          url: url.href,
          message: `GET ${url.href}: ${next.message}`,
        });
      }

      if (next.kind === "next" && visited.has(next.url.href)) {
        return yield* new PaginationError({
          url: url.href,
          message: `The paginator asked for ${next.url.href} again after ${url.href}, which would never end.`,
        });
      }

      const pages: ReadonlyArray<RecordPage> = [{ records: selection.records, url }];
      const result = [
        pages,
        next.kind === "next" ? Option.some(next.url) : Option.none<URL>(),
      ] as const;

      return result;
    });

    return Stream.paginate(firstPage(endpoint.paginator, endpoint.url), fetchPage);
  });
