import type { ResourceContext } from "@datatap/core";
import { Effect, Stream } from "effect";

import type { RestClient } from "./client.ts";
import { ResponseError } from "./errors.ts";
import type { RestError } from "./errors.ts";
import type { JsonObject, MappedRecord } from "./json.ts";
import { fillPath, includeParent } from "./parent.ts";
import type { ParentLink, ResourcePlan } from "./plan.ts";
import { resolveEndpoint, streamPages } from "./records.ts";
import type { RecordPage } from "./records.ts";
import type { ClientOptions } from "./types.ts";

interface Fetched extends RecordPage {
  readonly parent: { readonly record: JsonObject; readonly link: ParentLink } | undefined;
}

const pathFor = Effect.fnUntraced(function* (plan: ResourcePlan, parent: JsonObject, url: URL) {
  const filled = fillPath(plan.endpoint.path, parent);

  if (filled.kind === "invalid") {
    return yield* new ResponseError({
      url: url.href,
      message: `Resource "${plan.resource.name}" cannot build its path "${plan.endpoint.path}" from the parent record fetched from ${url.href}: ${filled.message}.`,
      cause: parent,
    });
  }

  return filled.path;
});

const keptBy =
  ({ resource }: ResourcePlan) =>
  (record: JsonObject) =>
    resource.map === undefined || resource.map(record) !== undefined;

const fetchPages = (
  plan: ResourcePlan,
  client: ClientOptions,
  context: Pick<ResourceContext, "lastValue" | "signal">,
  setEstimatedTotal: ((count: number) => void) | undefined,
): Stream.Stream<Fetched, RestError, RestClient> => {
  if (plan.parent === undefined) {
    return streamPages(
      resolveEndpoint(client, plan, plan.endpoint.path, context.lastValue),
      context.signal,
      setEstimatedTotal,
    ).pipe(Stream.map((page) => ({ ...page, parent: undefined })));
  }

  const link = plan.parent;

  const childPages = (record: JsonObject, url: URL) =>
    Stream.unwrap(
      Effect.map(pathFor(plan, record, url), (path) =>
        streamPages(
          resolveEndpoint(client, plan, path, context.lastValue),
          context.signal,
          undefined,
        ).pipe(Stream.map((page) => ({ ...page, parent: { record, link } }))),
      ),
    );

  return fetchPages(
    link.plan,
    client,
    { lastValue: undefined, signal: context.signal },
    undefined,
  ).pipe(
    Stream.flatMap((parentPage) =>
      Stream.fromIterable(parentPage.records.filter(keptBy(link.plan))).pipe(
        Stream.flatMap((record) => childPages(record, parentPage.url)),
      ),
    ),
  );
};

const shape = (plan: ResourcePlan) =>
  Effect.fnUntraced(function* ({ records, url, parent }: Fetched) {
    const { map } = plan.resource;
    const mapped: ReadonlyArray<MappedRecord> =
      map === undefined
        ? records
        : records.flatMap((record) => {
            const result = map(record);

            return result === undefined ? [] : [result];
          });

    if (parent === undefined) {
      return mapped;
    }

    const shaped: Array<MappedRecord> = [];

    for (const record of mapped) {
      const included = includeParent(
        record,
        parent.link.plan.resource.name,
        parent.link.include,
        parent.record,
      );

      if (included.kind === "conflict") {
        return yield* new ResponseError({
          url: url.href,
          message: `Resource "${plan.resource.name}" maps a record that already has the key "${included.key}", which include would overwrite. Rename that field in map.`,
          cause: record,
        });
      }

      shaped.push(included.record);
    }

    return shaped;
  });

export const loadPages = (plan: ResourcePlan, client: ClientOptions, context: ResourceContext) =>
  fetchPages(plan, client, context, context.setEstimatedTotal).pipe(
    Stream.mapEffect(shape(plan)),
    Stream.filter((page) => page.length > 0),
  );
