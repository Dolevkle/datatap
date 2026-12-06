import type { CursorValue } from "@datatap/core";
import { Effect, Option, Stream } from "effect";

import { RestClient } from "./client.ts";
import { PaginationError, ResponseError } from "./errors.ts";
import { selectRecords } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { estimatedTotalOf, firstPage, nextPage } from "./pagination.ts";
import type { Paginator } from "./pagination.ts";
import type { ResourcePlan } from "./plan.ts";
import { describeRequest, withParam } from "./request.ts";
import type { PageRequest } from "./request.ts";

const LEADING_SLASHES = /^\/+/;

export interface ResolvedEndpoint {
  readonly request: PageRequest;
  readonly headers: Headers;
  readonly dataPath: string | undefined;
  readonly paginator: Paginator;
}

const endpointHeaders = (plan: ResourcePlan) => {
  const headers = new Headers({ accept: "application/json", ...plan.headers });

  if (plan.postBody !== undefined) {
    headers.delete("content-type");
  }

  return headers;
};

export const resolveEndpoint = (
  plan: ResourcePlan,
  path: string,
  lastValue: CursorValue | undefined,
): ResolvedEndpoint => {
  const base = plan.baseUrl.endsWith("/") ? plan.baseUrl : `${plan.baseUrl}/`;
  const url = new URL(path.replace(LEADING_SLASHES, ""), base);
  const { cursor } = plan;

  for (const [name, value] of Object.entries(plan.params)) {
    url.searchParams.set(name, String(value));
  }

  const request: PageRequest =
    plan.postBody === undefined
      ? { method: "GET", url }
      : { method: "POST", url, body: plan.postBody };

  return {
    request:
      cursor !== undefined && lastValue !== undefined
        ? withParam(
            request,
            cursor.param,
            cursor.toParam === undefined ? lastValue : cursor.toParam(lastValue),
          )
        : request,
    headers: endpointHeaders(plan),
    dataPath: plan.dataPath,
    paginator: plan.paginator,
  };
};

export interface RecordPage {
  readonly records: ReadonlyArray<JsonObject>;
  readonly url: URL;
  readonly next: PageRequest | undefined;
}

export const streamPages = (
  endpoint: ResolvedEndpoint,
  resumeAt: PageRequest | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
) =>
  Stream.suspend(() => {
    const visited = new Set<string>();

    const fetchPage = Effect.fnUntraced(function* (request: PageRequest) {
      const client = yield* RestClient;
      const { url } = request;

      visited.add(describeRequest(request));

      const response = yield* client.get({ request, headers: endpoint.headers, signal });

      visited.add(describeRequest(response.request));

      const selection = selectRecords(response.body, endpoint.dataPath);

      if (selection.kind === "invalid") {
        return yield* new ResponseError({
          url: url.href,
          message: `${request.method} ${url.href}: ${selection.message}`,
          cause: response.body,
        });
      }

      const page = {
        request: response.request,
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
          message: `${request.method} ${url.href}: ${next.message}`,
        });
      }

      if (next.kind === "next" && visited.has(describeRequest(next.request))) {
        return yield* new PaginationError({
          url: url.href,
          message: `The paginator asked for ${describeRequest(next.request)} again after ${describeRequest(response.request)}, which would never end.`,
        });
      }

      const pages: ReadonlyArray<RecordPage> = [
        {
          records: selection.records,
          url,
          next: next.kind === "next" ? next.request : undefined,
        },
      ];
      const result = [
        pages,
        next.kind === "next" ? Option.some(next.request) : Option.none<PageRequest>(),
      ] as const;

      return result;
    });

    return Stream.paginate(resumeAt ?? firstPage(endpoint.paginator, endpoint.request), fetchPage);
  });
