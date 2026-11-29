import { Clock, Effect, Random, Schema } from "effect";

import { StateError } from "../errors.ts";
import type { PipelineError } from "../run-error.ts";
import type { LoadedResource, ResourceOutcome } from "../outcomes.ts";
import type { Resource } from "../resource.ts";
import { CancelledError, RunError } from "../run-error.ts";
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
  failedAt: number | undefined,
) =>
  new RunError({
    pipeline: context.pipeline,
    loadId: context.loadId,
    message: error.message,
    cause: error,
    resources: resources.map(
      (resource, index): ResourceOutcome =>
        loaded[index] ?? {
          status: index === failedAt ? "failed" : "skipped",
          resource: resource.name,
          table: resource.tableName,
        },
    ),
  });

const EMPTY_STATE: StoredState = { version: 1, tables: {}, resources: {} };

export const decodeState = (pipeline: string, stored: string | undefined) =>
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

const whenCancelled = (pipeline: string, signal: AbortSignal | undefined) =>
  signal === undefined
    ? Effect.never
    : Effect.callback<never, CancelledError>((resume) => {
        const cancel = () => {
          resume(
            Effect.fail(
              new CancelledError({ pipeline, message: `Pipeline "${pipeline}" was cancelled.` }),
            ),
          );
        };

        if (signal.aborted) {
          cancel();

          return;
        }

        signal.addEventListener("abort", cancel, { once: true });

        return Effect.sync(() => {
          signal.removeEventListener("abort", cancel);
        });
      });

export const runPipeline = Effect.fn("runPipeline")(function* (
  context: LoadContext,
  resources: ReadonlyArray<Resource>,
  signal: AbortSignal | undefined,
) {
  yield* Effect.annotateCurrentSpan({ pipeline: context.pipeline, loadId: context.loadId });

  const client = yield* DestinationClient;
  const progress = yield* Progress;
  const loaded: Array<LoadedResource> = [];
  const cancelled = whenCancelled(context.pipeline, signal);
  const failRun = (failedAt: number | undefined) => (error: PipelineError) =>
    runFailed(context, resources, loaded, error, failedAt);
  const stored = yield* client
    .readState(context.pipeline)
    .pipe(Effect.raceFirst(cancelled), Effect.mapError(failRun(undefined)));
  let state = yield* decodeState(context.pipeline, stored).pipe(
    Effect.mapError(failRun(undefined)),
  );

  for (const [index, resource] of resources.entries()) {
    const outcome = yield* loadResource(context, state, resource).pipe(
      Effect.raceFirst(cancelled),
      Effect.tapError((error) =>
        progress.report({ kind: "resource-failed", resource: resource.name, error }),
      ),
      Effect.mapError(failRun(index)),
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
