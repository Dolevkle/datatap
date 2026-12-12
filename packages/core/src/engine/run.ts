import { Clock, Effect, Random } from "effect";

import type { ResourceError } from "../run-error.ts";
import type { ResourceOutcome, ResourceResult } from "../outcomes.ts";
import type { Resource } from "../resource.ts";
import { whenCancelled } from "../abort.ts";
import { RunError } from "../run-error.ts";
import { loadResource, pastDeadline } from "./load.ts";
import type { LoadContext } from "./load.ts";
import { Progress } from "./progress.ts";

export interface LoadResult {
  readonly loadId: string;
  readonly resources: ReadonlyArray<ResourceResult>;
}

export const runFailed = (
  context: LoadContext,
  resources: ReadonlyArray<Resource>,
  loaded: ReadonlyArray<ResourceResult>,
  error: ResourceError,
  failedAt: number | undefined,
) =>
  new RunError({
    loadId: context.loadId,
    message: error.message,
    cause: error,
    resources: resources.map(
      (resource, index): ResourceOutcome =>
        loaded[index] ?? {
          status: index === failedAt ? "failed" : "skipped",
          resource: resource.name,
          table: resource.table,
        },
    ),
  });

export const makeLoadId = Effect.gen(function* () {
  const millis = yield* Clock.currentTimeMillis;
  const suffix = yield* Random.nextIntBetween(0, 36 ** 4);

  return `${millis.toString(36)}${suffix.toString(36).padStart(4, "0")}`;
});

export const runResources = Effect.fn("runResources")(function* (
  context: LoadContext,
  resources: ReadonlyArray<Resource>,
) {
  yield* Effect.annotateCurrentSpan({ loadId: context.loadId });

  const progress = yield* Progress;
  const loaded: Array<ResourceResult> = [];
  const failRun = (failedAt: number | undefined) => (error: ResourceError) =>
    runFailed(context, resources, loaded, error, failedAt);

  for (const [index, resource] of resources.entries()) {
    if (context.signal.aborted) {
      return yield* whenCancelled(context.signal).pipe(Effect.mapError(failRun(undefined)));
    }

    if (yield* pastDeadline(context)) {
      loaded.push({
        status: "skipped",
        resource: resource.name,
        table: resource.table,
        rowCount: 0,
        deletedCount: 0,
        schemaChanges: [],
      });

      continue;
    }

    const load = yield* loadResource(context, resource).pipe(
      Effect.tapError((error) =>
        progress.report({ kind: "resource-failed", resource: resource.name, error }),
      ),
      Effect.mapError(failRun(index)),
    );

    loaded.push(load);
  }

  const result: LoadResult = { loadId: context.loadId, resources: loaded };

  return result;
});
