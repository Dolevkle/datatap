import { Effect, Layer } from "effect";

import type { Destination } from "./destination.ts";
import { DestinationClient } from "./engine/client.ts";
import { makeLoadId, runFailed, runResources } from "./engine/run.ts";
import type { LoadResult } from "./engine/run.ts";
import { Progress } from "./engine/progress.ts";
import type { ProgressEvent } from "./engine/progress.ts";
import type { Resource } from "./resource.ts";

export interface DatatapOptions {
  readonly destination: Destination;
  readonly batchSize?: number | undefined;
}

export interface RunOptions {
  readonly signal?: AbortSignal | undefined;
  readonly fullRefresh?: boolean | undefined;
  readonly onProgress?: ((event: ProgressEvent) => void) | undefined;
}

export interface Datatap {
  readonly run: (
    resources: Resource | ReadonlyArray<Resource>,
    options?: RunOptions,
  ) => Promise<LoadResult>;
}

const DEFAULT_BATCH_SIZE = 1000;

export const datatap = (options: DatatapOptions): Datatap => {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new TypeError(`batchSize must be a positive integer, got ${String(batchSize)}.`);
  }

  const destination = DestinationClient.layer(options.destination);

  return {
    run: (target, runOptions) => {
      const resources = "load" in target ? [target] : target;
      const services = Layer.mergeAll(destination, Progress.layer(runOptions?.onProgress));
      const signal = runOptions?.signal ?? new AbortController().signal;
      const program = Effect.gen(function* () {
        const context = {
          loadId: yield* makeLoadId,
          batchSize,
          fullRefresh: runOptions?.fullRefresh ?? false,
          signal,
        };

        return yield* runResources(context, resources).pipe(
          Effect.provide(services),
          Effect.mapError((error) =>
            error._tag === "RunError" ? error : runFailed(context, resources, [], error, undefined),
          ),
        );
      });

      return Effect.runPromise(program);
    },
  };
};
