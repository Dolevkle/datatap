import { Clock, Effect, Random, Schema } from "effect";

import { RunError, StateError } from "../errors.ts";
import type { PipelineError } from "../errors.ts";
import type { LoadedResource, ResourceOutcome } from "../outcomes.ts";
import type { Resource } from "../resource.ts";
import type { StoredState } from "../schema/types.ts";
import { StateJson } from "../state.ts";
import { DestinationClient } from "./client.ts";
import { loadResource } from "./load.ts";
import type { LoadContext } from "./load.ts";
import { Progress } from "./progress.ts";

export interface LoadResult {
  readonly pipeline: string;
  readonly loadId: string;
  readonly resources: ReadonlyArray<LoadedResource>;
}

export const runFailed = (
  context: LoadContext,
  resources: ReadonlyArray<Resource>,
  loaded: ReadonlyArray<LoadedResource>,
  error: PipelineError,
  failed: Resource | undefined,
) =>
  new RunError({
    pipeline: context.pipeline,
    loadId: context.loadId,
    message: error.message,
    cause: error,
    resources: resources.map(
      (resource, index): ResourceOutcome =>
        loaded[index] ?? {
          status: resource === failed ? "failed" : "skipped",
          resource: resource.name,
          table: resource.tableName,
        },
    ),
  });

const EMPTY_STATE: StoredState = { version: 1, tables: {}, resources: {} };

const decodeState = (pipeline: string, stored: string | undefined) =>
  stored === undefined
    ? Effect.succeed(EMPTY_STATE)
    : Schema.decodeEffect(StateJson)(stored).pipe(
        Effect.mapError(
          (cause) =>
            new StateError({
              pipeline,
              message: `The stored state of pipeline "${pipeline}" is not valid datatap state.`,
              cause,
            }),
        ),
      );

export const makeLoadId = Effect.gen(function* () {
  const millis = yield* Clock.currentTimeMillis;
  const suffix = yield* Random.nextIntBetween(0, 36 ** 4);

  return `${millis.toString(36)}${suffix.toString(36).padStart(4, "0")}`;
});

export const runPipeline = Effect.fn("runPipeline")(function* (
  context: LoadContext,
  resources: ReadonlyArray<Resource>,
) {
  yield* Effect.annotateCurrentSpan({ pipeline: context.pipeline, loadId: context.loadId });

  const client = yield* DestinationClient;
  const progress = yield* Progress;
  const loaded: Array<LoadedResource> = [];
  const failRun = (failed: Resource | undefined) => (error: PipelineError) =>
    runFailed(context, resources, loaded, error, failed);
  const stored = yield* client
    .readState(context.pipeline)
    .pipe(Effect.mapError(failRun(undefined)));
  let state = yield* decodeState(context.pipeline, stored).pipe(
    Effect.mapError(failRun(undefined)),
  );

  for (const resource of resources) {
    const outcome = yield* loadResource(context, state, resource).pipe(
      Effect.tapError((error) =>
        progress.report({ kind: "resource-failed", resource: resource.name, error }),
      ),
      Effect.mapError(failRun(resource)),
    );

    state = outcome.state;
    loaded.push(outcome.load);
  }

  const result: LoadResult = {
    pipeline: context.pipeline,
    loadId: context.loadId,
    resources: loaded,
  };

  return result;
});
