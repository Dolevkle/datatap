import { defineResource, defineSource } from "@datatap/core";
import type { CursorValue, Resource, Source, WriteOptions } from "@datatap/core";
import { Ref, Stream } from "effect";

import { RestClient } from "./client.ts";
import { streamRecords } from "./records.ts";
import type { ResolvedEndpoint } from "./records.ts";
import type {
  ClientOptions,
  EndpointOptions,
  IncrementalParam,
  RestApiOptions,
  RestResourceOptions,
} from "./types.ts";

const LEADING_SLASHES = /^\/+/;

const requirePositive = (label: string, value: number | undefined) => {
  if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
    throw new TypeError(`${label} must be a positive number, got ${String(value)}.`);
  }
};

const requireNonNegative = (label: string, value: number | undefined) => {
  if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
    throw new TypeError(`${label} must be zero or more, got ${String(value)}.`);
  }
};

const validateClient = (client: ClientOptions) => {
  if (!URL.canParse(client.baseUrl)) {
    throw new TypeError(`baseUrl must be an absolute URL, got "${client.baseUrl}".`);
  }

  requirePositive("requestsPerSecond", client.requestsPerSecond);
  requireNonNegative("retry.maxRetries", client.retry?.maxRetries);
  requireNonNegative("retry.baseDelayMs", client.retry?.baseDelayMs);
  requireNonNegative("retry.maxDelayMs", client.retry?.maxDelayMs);
};

const endpointOf = (resource: RestResourceOptions): EndpointOptions => {
  if (resource.endpoint === undefined) {
    return { path: resource.name };
  }

  return typeof resource.endpoint === "string" ? { path: resource.endpoint } : resource.endpoint;
};

const resolveEndpoint = (
  client: ClientOptions,
  resource: RestResourceOptions,
  lastValue: CursorValue | undefined,
): ResolvedEndpoint => {
  const endpoint = endpointOf(resource);
  const base = client.baseUrl.endsWith("/") ? client.baseUrl : `${client.baseUrl}/`;
  const url = new URL(endpoint.path.replace(LEADING_SLASHES, ""), base);
  const incremental: IncrementalParam | undefined = resource.incremental;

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
    map: resource.map,
  };
};

const writeOptionsOf = (resource: RestResourceOptions): WriteOptions =>
  resource.writeDisposition === "merge"
    ? { writeDisposition: "merge", primaryKey: resource.primaryKey }
    : { writeDisposition: resource.writeDisposition, primaryKey: resource.primaryKey };

/**
 * Defines a source from a REST API description. Each resource pages through its endpoint, retries
 * transient failures, and, when `incremental` is set, sends the stored cursor as a query parameter.
 */
export const restApi = (options: RestApiOptions): Source => {
  validateClient(options.client);

  const client = RestClient.layer(options.client, Ref.makeUnsafe(0));

  const toResource = (resource: RestResourceOptions): Resource =>
    defineResource({
      ...writeOptionsOf(resource),
      name: resource.name,
      tableName: resource.tableName,
      incremental:
        resource.incremental === undefined
          ? undefined
          : {
              cursor: resource.incremental.cursor,
              initialValue: resource.incremental.initialValue,
            },
      load: ({ lastValue, signal }) =>
        Stream.toAsyncIterable(
          streamRecords(resolveEndpoint(options.client, resource, lastValue), signal).pipe(
            Stream.provide(client),
          ),
        ),
    });

  return defineSource({
    name: options.name,
    resources: options.resources.map((resource) =>
      toResource(typeof resource === "string" ? { name: resource } : resource),
    ),
  });
};
