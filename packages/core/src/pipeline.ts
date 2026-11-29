import { Effect } from "effect";

import type { Destination } from "./destination.ts";
import { DestinationClient } from "./engine/client.ts";
import { runPipeline } from "./engine/run.ts";
import type { LoadResult } from "./engine/run.ts";
import type { Resource } from "./resource.ts";
import type { Source } from "./source.ts";

/** Options for {@link createPipeline}. */
export interface PipelineOptions {
  readonly name: string;
  readonly destination: Destination;
  readonly batchSize?: number;
}

/** Options for one {@link Pipeline.run}. */
export interface RunOptions {
  readonly signal?: AbortSignal;
}

/** What to load: a source, one resource, or a list of resources. */
export type RunTarget = Source | Resource | ReadonlyArray<Resource>;

/** A named, stateful binding of sources to a destination. */
export interface Pipeline {
  readonly name: string;
  readonly run: (target: RunTarget, options?: RunOptions) => Promise<LoadResult>;
}

const DEFAULT_BATCH_SIZE = 1000;

const resourcesOf = (target: RunTarget): ReadonlyArray<Resource> => {
  if ("kind" in target) {
    return target.kind === "source" ? target.resources : [target];
  }

  return target;
};

/**
 * Creates a pipeline. Each `run` loads every resource in its own transaction, together with its
 * schema and incremental state, and rejects with a {@link PipelineError} on the first failure.
 */
export const createPipeline = (options: PipelineOptions): Pipeline => {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

  if (options.name.trim() === "") {
    throw new TypeError("A pipeline needs a non-empty name.");
  }

  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new TypeError(`batchSize must be a positive integer, got ${String(batchSize)}.`);
  }

  const config = { pipeline: options.name, batchSize };
  const destination = DestinationClient.layer(options.destination);

  return {
    name: options.name,
    run: (target, runOptions) =>
      Effect.runPromise(
        runPipeline(config, resourcesOf(target)).pipe(Effect.provide(destination)),
        { signal: runOptions?.signal },
      ),
  };
};
