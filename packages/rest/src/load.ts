import type { CursorValue, Position, ResourceContext } from "@datatap/core";
import { Clock, Effect, Stream } from "effect";
import type { Layer } from "effect";

import type { RestClient } from "./client.ts";
import { ResponseError } from "./errors.ts";
import type { RestError } from "./errors.ts";
import type { RestRecord } from "./json.ts";
import { fillPath, includeParent } from "./parent.ts";
import type { ParentLink, ResourcePlan } from "./plan.ts";
import { resolveEndpoint, streamPages } from "./records.ts";
import type { RecordPage, ResolvedEndpoint } from "./records.ts";
import type { PageRequest } from "./request.ts";
import { DONE, positionOfNext, positionOfWindows, requestAt, windowsAt } from "./resume.ts";
import type { WindowState } from "./resume.ts";
import { keyOf, spansOf, windowEndpoint } from "./window.ts";
import type { WindowPlan } from "./window.ts";

export interface Fetched {
  readonly records: ReadonlyArray<RestRecord>;
  readonly url: URL;
  readonly position: Position | undefined;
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

export interface PagedSource {
  readonly name: string;
  readonly baseUrl: string;
  readonly validate: ResourcePlan["validate"];
  readonly keep: ResourcePlan["keep"];
  readonly credentialParam: string | undefined;
  readonly client: Layer.Layer<RestClient>;
}

const keptRecords = (source: PagedSource) =>
  Effect.fnUntraced(function* ({ records, url, next }: RecordPage) {
    const { validate, keep } = source;
    const decoded = validate === undefined ? records : yield* validate(records, url);

    return { records: keep === undefined ? decoded : decoded.filter(keep), url, next };
  });

const ownPages = (
  source: PagedSource,
  endpoint: ResolvedEndpoint,
  resumeAt: PageRequest | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
) =>
  streamPages(endpoint, resumeAt, signal, setEstimatedTotal).pipe(
    Stream.mapEffect(keptRecords(source)),
    Stream.provide(source.client),
  );

export const pagedPages = (
  source: PagedSource,
  endpoint: ResolvedEndpoint,
  resumeFrom: string | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
): Stream.Stream<Fetched, RestError> => {
  const { method } = endpoint.request;
  const own = (resumeAt: PageRequest | undefined) =>
    ownPages(source, endpoint, resumeAt, signal, setEstimatedTotal).pipe(
      Stream.map(({ records, url, next }) => ({
        records,
        url,
        position:
          next === undefined
            ? undefined
            : positionOfNext(source.name, method, next, source.credentialParam),
        parent: undefined,
      })),
    );

  return resumeFrom === undefined
    ? own(undefined)
    : Stream.unwrap(Effect.map(requestAt(source, method, resumeFrom), own));
};

const methodOf = (plan: ResourcePlan) => (plan.postBody === undefined ? "GET" : "POST");

const windowedPages = (
  plan: ResourcePlan,
  window: WindowPlan,
  resumeFrom: string | undefined,
  signal: AbortSignal,
): Stream.Stream<Fetched, RestError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const resourceMethod = methodOf(plan);
      const resumed =
        resumeFrom === undefined
          ? {
              end: yield* Clock.currentTimeMillis,
              doneBefore: window.start,
              states: new Map<string, WindowState>(),
            }
          : yield* windowsAt(plan, resourceMethod, window, resumeFrom);
      const { end } = resumed;
      const endpoint = resolveEndpoint(plan, plan.path, undefined);
      const nextPending = (
        iterator: ReturnType<typeof spansOf>,
      ):
        | readonly [
            {
              readonly span: { readonly start: number; readonly end: number };
              readonly key: string;
              readonly resumeAt: PageRequest | undefined;
            },
            ReturnType<typeof spansOf>,
          ]
        | undefined => {
        for (let step = iterator.next(); step.done !== true; step = iterator.next()) {
          const span = step.value;
          const key = keyOf(span);
          const state = resumed.states.get(key);

          if (state !== DONE) {
            return [{ span, key, resumeAt: state }, iterator];
          }
        }

        return undefined;
      };
      const pending = Stream.unfold(spansOf(resumed.doneBefore, end, window.stepMs), (iterator) =>
        Effect.sync(() => nextPending(iterator)),
      );

      return pending.pipe(
        Stream.flatMap(
          ({ span, key, resumeAt }) =>
            ownPages(
              plan,
              windowEndpoint(endpoint, window, span),
              resumeAt,
              signal,
              undefined,
            ).pipe(Stream.map((page) => ({ key, page }))),
          { concurrency: plan.concurrency, bufferSize: 1 },
        ),
        Stream.mapAccum(
          () => ({
            doneBefore: resumed.doneBefore,
            states: resumed.states,
          }),
          (before, { key, page }) => {
            const states = new Map(before.states).set(key, page.next ?? DONE);
            let { doneBefore } = before;

            while (doneBefore < end) {
              const head = new Date(doneBefore).toISOString();

              if (states.get(head) !== DONE) {
                break;
              }

              states.delete(head);
              doneBefore += window.stepMs;
            }

            const finished = doneBefore >= end;
            const fetched: Fetched = {
              records: page.records,
              url: page.url,
              parent: undefined,
              position: finished
                ? undefined
                : positionOfWindows(
                    plan.name,
                    resourceMethod,
                    window,
                    { end, doneBefore, states },
                    plan.credentialParam,
                  ),
            };

            return [{ doneBefore, states }, [fetched]];
          },
        ),
      );
    }),
  );

const fetchPages = (
  plan: ResourcePlan,
  lastValue: CursorValue | undefined,
  resumeFrom: string | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
): Stream.Stream<Fetched, RestError> => {
  if (plan.parent === undefined) {
    if (plan.window !== undefined && lastValue === undefined) {
      return windowedPages(plan, plan.window, resumeFrom, signal);
    }

    return pagedPages(
      plan,
      resolveEndpoint(plan, plan.path, lastValue),
      resumeFrom,
      signal,
      setEstimatedTotal,
    );
  }

  const link = plan.parent;

  const childPages = ({ record, url }: { readonly record: RestRecord; readonly url: URL }) =>
    Stream.unwrap(
      Effect.map(pathFor(plan, record, url), (path) =>
        ownPages(plan, resolveEndpoint(plan, path, lastValue), undefined, signal, undefined).pipe(
          Stream.map(({ records, url }) => ({
            records,
            url,
            position: undefined,
            parent: { record, link },
          })),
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

const itemsOf = ({ records, position }: Fetched) => {
  const items: Array<ReadonlyArray<RestRecord> | Position> = [];

  if (records.length > 0) {
    items.push(records);
  }

  if (position !== undefined) {
    items.push(position);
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
    Stream.flatMap((page) => Stream.fromIterable(itemsOf(page))),
  );

export const loadPaged = (
  source: PagedSource,
  endpoint: ResolvedEndpoint,
  context: ResourceContext,
) =>
  Stream.toAsyncIterable(
    pagedPages(
      source,
      endpoint,
      context.resumeFrom,
      context.signal,
      context.setEstimatedTotal,
    ).pipe(Stream.flatMap((page) => Stream.fromIterable(itemsOf(page)))),
  );
