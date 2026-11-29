import { Effect, Option, Stream } from "effect";

import { RestClient } from "./client.ts";
import { PaginationError, ResponseError } from "./errors.ts";
import { selectRecords } from "./json.ts";
import type { JsonObject, MappedRecord } from "./json.ts";
import { estimatedTotalOf, firstPage, nextPage } from "./pagination.ts";
import type { Paginator } from "./pagination.ts";

export interface ResolvedEndpoint {
  readonly url: URL;
  readonly headers: Headers;
  readonly dataPath: string | undefined;
  readonly paginator: Paginator;
  readonly map: ((record: JsonObject) => MappedRecord | undefined) | undefined;
}

const applyMap = (
  records: ReadonlyArray<JsonObject>,
  map: ((record: JsonObject) => MappedRecord | undefined) | undefined,
): ReadonlyArray<MappedRecord> =>
  map === undefined
    ? records
    : records.flatMap((record) => {
        const mapped = map(record);

        return mapped === undefined ? [] : [mapped];
      });

export const streamRecords = (
  endpoint: ResolvedEndpoint,
  signal: AbortSignal | undefined,
  setEstimatedTotal: (count: number) => void,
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
        setEstimatedTotal(estimatedTotal);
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

      const result = [
        applyMap(selection.records, endpoint.map),
        next.kind === "next" ? Option.some(next.url) : Option.none<URL>(),
      ] as const;

      return result;
    });

    return Stream.paginate(firstPage(endpoint.paginator, endpoint.url), fetchPage);
  });
