import type { CursorValue, ResourceContext } from "@datatap/core";
import { Effect, Stream } from "effect";

import { ResponseError } from "./errors.ts";
import type { RestError } from "./errors.ts";
import type { RestRecord } from "./json.ts";
import { fillPath, includeParent } from "./parent.ts";
import type { ParentLink, ResourcePlan } from "./plan.ts";
import { resolveEndpoint, streamPages } from "./records.ts";
import type { RecordPage } from "./records.ts";

interface Fetched {
  readonly records: ReadonlyArray<RestRecord>;
  readonly url: URL;
  readonly parent: { readonly record: RestRecord; readonly link: ParentLink } | undefined;
}

const pathFor = Effect.fnUntraced(function* (plan: ResourcePlan, parent: RestRecord, url: URL) {
  const filled = fillPath(plan.path, parent);

  if (filled.kind === "invalid") {
    return yield* new ResponseError({
      url: url.href,
      message: `Resource "${plan.name}" cannot build its path "${plan.path}" from the parent record fetched from ${url.href}: ${filled.message}.`,
      cause: parent,
    });
  }

  return filled.path;
});

const keptRecords = (plan: ResourcePlan) =>
  Effect.fnUntraced(function* ({ records, url }: RecordPage) {
    const { validate, keep } = plan;
    const decoded = validate === undefined ? records : yield* validate(records, url);

    return { records: keep === undefined ? decoded : decoded.filter(keep), url };
  });

const ownPages = (
  plan: ResourcePlan,
  path: string,
  lastValue: CursorValue | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
) =>
  streamPages(resolveEndpoint(plan, path, lastValue), signal, setEstimatedTotal).pipe(
    Stream.mapEffect(keptRecords(plan)),
    Stream.provide(plan.client),
  );

const fetchPages = (
  plan: ResourcePlan,
  lastValue: CursorValue | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
): Stream.Stream<Fetched, RestError> => {
  if (plan.parent === undefined) {
    return ownPages(plan, plan.path, lastValue, signal, setEstimatedTotal).pipe(
      Stream.map((page) => ({ ...page, parent: undefined })),
    );
  }

  const link = plan.parent;

  const childPages = ({ record, url }: { readonly record: RestRecord; readonly url: URL }) =>
    Stream.unwrap(
      Effect.map(pathFor(plan, record, url), (path) =>
        ownPages(plan, path, lastValue, signal, undefined).pipe(
          Stream.map((page) => ({ ...page, parent: { record, link } })),
        ),
      ),
    );

  const parents = fetchPages(link.plan, undefined, signal, undefined).pipe(
    Stream.flatMap(({ records, url }) =>
      Stream.fromIterable(records.map((record) => ({ record, url }))),
    ),
  );

  return plan.concurrency === 1
    ? parents.pipe(Stream.flatMap(childPages))
    : parents.pipe(
        Stream.mapEffect((parent) => Stream.runCollect(childPages(parent)), {
          concurrency: plan.concurrency,
        }),
        Stream.flattenIterable,
      );
};

const shape = (plan: ResourcePlan) =>
  Effect.fnUntraced(function* ({ records, url, parent }: Fetched) {
    if (parent === undefined) {
      return records;
    }

    const shaped: Array<RestRecord> = [];

    for (const record of records) {
      const included = includeParent(
        record,
        parent.link.plan.name,
        parent.link.include,
        parent.record,
      );

      if (included.kind === "conflict") {
        return yield* new ResponseError({
          url: url.href,
          message: `Resource "${plan.name}" got a record that already has the key "${included.key}", which include would overwrite. Rename that field in the schema.`,
          cause: record,
        });
      }

      shaped.push(included.record);
    }

    return shaped;
  });

export const loadPages = (plan: ResourcePlan, context: ResourceContext) =>
  fetchPages(plan, context.lastValue, context.signal, context.setEstimatedTotal).pipe(
    Stream.mapEffect(shape(plan)),
    Stream.filter((page) => page.length > 0),
  );
