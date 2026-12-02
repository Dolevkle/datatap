import { defineResource, defineSource } from "@datatap/core";
import type { Resource, Source } from "@datatap/core";
import { Ref, Stream } from "effect";

import { RestClient } from "./client.ts";
import { loadPages } from "./load.ts";
import { planResources } from "./plan.ts";
import type { ResourcePlan } from "./plan.ts";
import type { ClientOptions, RestApiOptions } from "./types.ts";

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

export const restApi = (options: RestApiOptions): Source => {
  validateClient(options.client);

  const client = RestClient.layer(options.client, Ref.makeUnsafe(0));

  const toResource = (plan: ResourcePlan): Resource => {
    const { resource } = plan;

    return defineResource({
      ...resource,
      load: (context) =>
        Stream.toAsyncIterable(
          loadPages(plan, options.client, context).pipe(Stream.provide(client)),
        ),
    });
  };

  return defineSource({
    name: options.name,
    resources: planResources(
      options.resources.map((resource) =>
        typeof resource === "string" ? { name: resource } : resource,
      ),
    ).map(toResource),
  });
};
