import { Effect, Layer } from "effect";

import type { DatabaseSchema } from "./database-schema.ts";
import type { Destination } from "./destination.ts";
import { DestinationClient } from "./engine/client.ts";
import { makeLoadId, runFailed, runPipeline } from "./engine/run.ts";
import type { LoadResult } from "./engine/run.ts";
import { describeSchema } from "./engine/schema.ts";
import { Progress } from "./engine/progress.ts";
import type { ProgressEvent } from "./engine/progress.ts";
import type { Resource } from "./resource.ts";
import { requireName } from "./schema/naming.ts";
import type { Source } from "./source.ts";

export interface PipelineOptions {
  readonly name: string;
  readonly destination: Destination;
  readonly batchSize?: number;
}

export interface RunOptions {
  readonly signal?: AbortSignal | undefined;
  readonly fullRefresh?: boolean | undefined;
  readonly onProgress?: ((event: ProgressEvent) => void) | undefined;
}

export type RunTarget = Source | Resource | ReadonlyArray<Resource>;

export interface Pipeline {
  readonly name: string;
  readonly run: (target: RunTarget, options?: RunOptions) => Promise<LoadResult>;
  readonly schema: () => Promise<DatabaseSchema>;
}

const DEFAULT_BATCH_SIZE = 1000;

const resourcesOf = (target: RunTarget): ReadonlyArray<Resource> => {
  if ("kind" in target) {
    return target.kind === "source" ? target.resources : [target];
  }

  return target;
};

export const createPipeline = (options: PipelineOptions): Pipeline => {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

  requireName("pipeline", options.name);

  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new TypeError(`batchSize must be a positive integer, got ${String(batchSize)}.`);
  }

  const destination = DestinationClient.layer(options.destination);

  return {
    name: options.name,
    run: (target, runOptions) => {
      const resources = resourcesOf(target);
      const services = Layer.mergeAll(destination, Progress.layer(runOptions?.onProgress));
      const program = Effect.gen(function* () {
        const context = {
          pipeline: options.name,
          loadId: yield* makeLoadId,
          batchSize,
          fullRefresh: runOptions?.fullRefresh ?? false,
        };

        return yield* runPipeline(context, resources, runOptions?.signal).pipe(
          Effect.provide(services),
          Effect.mapError((error) =>
            error._tag === "RunError" ? error : runFailed(context, resources, [], error, undefined),
          ),
        );
      });

      return Effect.runPromise(program);
    },
    schema: () =>
      Effect.runPromise(
        describeSchema(options.name, options.destination).pipe(Effect.provide(destination)),
      ),
  };
};
