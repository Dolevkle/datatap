import type { CursorValue, Position, ResourceContext } from "@datatap/core";
import { Effect, Stream } from "effect";

import { ResponseError } from "./errors.ts";
import type { RestError } from "./errors.ts";
import type { RestRecord } from "./json.ts";
import { fillPath, includeParent } from "./parent.ts";
import type { ParentLink, ResourcePlan } from "./plan.ts";
import { resolveEndpoint, streamPages } from "./records.ts";
import type { RecordPage } from "./records.ts";
import type { PageRequest } from "./request.ts";
import { positionOfNext, requestAt } from "./resume.ts";

interface Fetched {
  readonly records: ReadonlyArray<RestRecord>;
  readonly url: URL;
  readonly next: PageRequest | undefined;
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
  Effect.fnUntraced(function* ({ records, url, next }: RecordPage) {
    const { validate, keep } = plan;
    const decoded = validate === undefined ? records : yield* validate(records, url);

    return { records: keep === undefined ? decoded : decoded.filter(keep), url, next };
  });

const ownPages = (
  plan: ResourcePlan,
  path: string,
  lastValue: CursorValue | undefined,
  resumeAt: PageRequest | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
) =>
  streamPages(resolveEndpoint(plan, path, lastValue), resumeAt, signal, setEstimatedTotal).pipe(
    Stream.mapEffect(keptRecords(plan)),
    Stream.provide(plan.client),
  );

const fetchPages = (
  plan: ResourcePlan,
  lastValue: CursorValue | undefined,
  resumeFrom: string | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
): Stream.Stream<Fetched, RestError> => {
  if (plan.parent === undefined) {
    const own = (resumeAt: PageRequest | undefined) =>
      ownPages(plan, plan.path, lastValue, resumeAt, signal, setEstimatedTotal).pipe(
        Stream.map((page) => ({ ...page, parent: undefined })),
      );

    return resumeFrom === undefined
      ? own(undefined)
      : Stream.unwrap(
          Effect.map(
            requestAt(plan, plan.postBody === undefined ? "GET" : "POST", resumeFrom),
            own,
          ),
        );
  }

  const link = plan.parent;

  const childPages = ({ record, url }: { readonly record: RestRecord; readonly url: URL }) =>
    Stream.unwrap(
      Effect.map(pathFor(plan, record, url), (path) =>
        ownPages(plan, path, lastValue, undefined, signal, undefined).pipe(
          Stream.map((page) => ({ ...page, parent: { record, link } })),
        ),
      ),
    );

  const parents = fetchPages(link.plan, undefined, undefined, signal, undefined).pipe(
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
  Effect.fnUntraced(function* (page: Fetched) {
    const { records, url, parent } = page;

    if (parent === undefined) {
      return page;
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

    return { ...page, records: shaped };
  });

const itemsOf = (plan: ResourcePlan, { records, next }: Fetched) => {
  const items: Array<ReadonlyArray<RestRecord> | Position> = [];

  if (records.length > 0) {
    items.push(records);
  }

  if (plan.parent === undefined && next !== undefined) {
    items.push(
      positionOfNext(
        plan.name,
        plan.postBody === undefined ? "GET" : "POST",
        next,
        plan.credentialParam,
      ),
    );
  }

  return items;
};

export const loadPages = (plan: ResourcePlan, context: ResourceContext) =>
  fetchPages(
    plan,
    context.lastValue,
    context.resumeFrom,
    context.signal,
    context.setEstimatedTotal,
  ).pipe(
    Stream.mapEffect(shape(plan)),
    Stream.flatMap((page) => Stream.fromIterable(itemsOf(plan, page))),
  );
