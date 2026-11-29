import { Effect, Predicate, Stream } from "effect";

import { DataError, ExtractError } from "../errors.ts";
import { classifyCause, describeCause } from "../failure.ts";
import type { Resource, ResourceContext, ResourceItems } from "../resource.ts";
import type { DataRecord } from "../schema/types.ts";
import type { CursorTracker } from "./incremental.ts";

const isPage = (item: unknown): item is ReadonlyArray<unknown> => Array.isArray(item);

async function* fromSyncIterable(items: Iterable<object>) {
  yield* items;
}

const toAsyncIterable = (items: ResourceItems): AsyncIterable<object> =>
  Symbol.asyncIterator in items ? items : fromSyncIterable(items);

const extractError = (resource: Resource, cause: unknown) =>
  new ExtractError({
    resource: resource.name,
    message: `Resource "${resource.name}" failed: ${describeCause(cause)}`,
    ...classifyCause(cause),
    cause,
  });

export const extractItems = (resource: Resource, context: Omit<ResourceContext, "signal">) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (aborter) => Effect.sync(() => aborter.abort()),
      );
      const items = yield* Effect.try({
        try: () => resource.load({ ...context, signal: controller.signal }),
        catch: (cause) => extractError(resource, cause),
      });

      return Stream.fromAsyncIterable(toAsyncIterable(items), (cause) =>
        extractError(resource, cause),
      );
    }),
  ).pipe(
    Stream.map((item): ReadonlyArray<unknown> => (isPage(item) ? item : [item])),
    Stream.flattenIterable,
  );

export const admitBatch = Effect.fnUntraced(function* (
  resource: Resource,
  tracker: CursorTracker | undefined,
  batch: ReadonlyArray<unknown>,
): Effect.fn.Return<ReadonlyArray<DataRecord>, DataError> {
  const admitted: Array<DataRecord> = [];

  for (const item of batch) {
    if (!Predicate.isObject(item)) {
      return yield* new DataError({
        resource: resource.name,
        message: `Resource "${resource.name}" yielded ${item === null ? "null" : typeof item} where a record object was expected.`,
      });
    }

    const record: DataRecord = new Map(Object.entries(item));
    const admission = tracker?.admit(record) ?? { kind: "keep" };

    if (admission.kind === "invalid") {
      return yield* new DataError({ resource: resource.name, message: admission.message });
    }

    if (admission.kind === "keep") {
      admitted.push(record);
    }
  }

  return admitted;
});
