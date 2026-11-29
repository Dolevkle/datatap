import { Clock, Effect, Random, Schema } from "effect";

import type { Destination } from "../destination.ts";
import { StateError } from "../errors.ts";
import type { Resource } from "../resource.ts";
import type { StoredState } from "../schema/types.ts";
import { StateJson } from "../state.ts";
import { attempt } from "./attempt.ts";
import { loadResource } from "./load.ts";
import type { ResourceLoad } from "./load.ts";

export interface RunConfig {
  readonly pipeline: string;
  readonly destination: Destination;
  readonly batchSize: number;
}

export interface LoadResult {
  readonly pipeline: string;
  readonly loadId: string;
  readonly resources: ReadonlyArray<ResourceLoad>;
}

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

const makeLoadId = Effect.gen(function* () {
  const millis = yield* Clock.currentTimeMillis;
  const suffix = yield* Random.nextIntBetween(0, 36 ** 4);

  return `${millis.toString(36)}${suffix.toString(36).padStart(4, "0")}`;
});

export const runPipeline = Effect.fn("runPipeline")(function* (
  config: RunConfig,
  resources: ReadonlyArray<Resource>,
) {
  const { destination } = config;
  const connection = yield* Effect.acquireRelease(
    attempt(destination, "connect", () => destination.connect()),
    (open) => attempt(destination, "close", () => open.close()).pipe(Effect.ignore),
  );
  const stored = yield* attempt(destination, "read state", () =>
    connection.readState(config.pipeline),
  );
  const loadId = yield* makeLoadId;
  const context = { ...config, connection, loadId };
  const loads: Array<ResourceLoad> = [];
  let state = yield* decodeState(config.pipeline, stored);

  for (const resource of resources) {
    const outcome = yield* loadResource(context, state, resource);

    state = outcome.state;
    loads.push(outcome.load);
  }

  const result: LoadResult = { pipeline: config.pipeline, loadId, resources: loads };

  return result;
}, Effect.scoped);
