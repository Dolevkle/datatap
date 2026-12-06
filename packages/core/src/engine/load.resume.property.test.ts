import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Layer, Schema } from "effect";

import { positional, shapedResource } from "../checkpoint.test-utils.ts";
import type { Source } from "../checkpoint.test-utils.ts";
import { memory } from "../memory.ts";
import { intBetween } from "../property.test-utils.ts";
import { StateJson } from "../state.ts";
import { DestinationClient } from "./client.ts";
import { Progress } from "./progress.ts";
import { runResources } from "./run.ts";

const Resumable = Schema.Struct({
  completed: intBetween(0, 20),
  startedFrom: intBetween(0, 20),
  position: intBetween(0, 5),
  restart: Schema.Boolean,
});

const encodeState = Schema.encodeSync(StateJson);

describe("a run that resumes another run's progress", () => {
  it.effect.prop(
    "hands the source the lastValue and the position of the stored progress, and the completed cursor only after a restart",
    [Resumable],
    ([{ completed, startedFrom, position, restart }]) =>
      Effect.gen(function* () {
        const destination = memory();
        const connection = yield* Effect.promise(() => destination.connect());
        const signal = yield* Effect.abortSignal;

        yield* Effect.promise(async () => {
          const transaction = await connection.begin();

          await transaction.claim("items", signal);
          await transaction.writeState(
            "items",
            encodeState({
              version: 2,
              cursor: { field: "cursor", value: completed, boundary: [] },
              progress: {
                loadId: "earlier",
                position: String(position),
                startedFrom,
                high: undefined,
              },
            }),
          );
          await transaction.commit(signal);
          await connection.close();
        });

        const seen: NonNullable<Source["seen"]> = [];
        const source = shapedResource(
          { write: "append", incremental: "cursor" },
          positional([], { seen }),
        );

        yield* Clock.currentTimeMillis;
        yield* runResources(
          {
            loadId: "mine",
            batchSize: 1,
            fullRefresh: false,
            restart,
            deadlineAt: undefined,
            signal,
          },
          [source],
        ).pipe(
          Effect.provide(
            Layer.mergeAll(DestinationClient.layer(destination), Progress.layer(undefined)),
          ),
        );

        expect(seen).toStrictEqual([
          restart
            ? { lastValue: completed, resumeFrom: undefined }
            : { lastValue: startedFrom, resumeFrom: String(position) },
        ]);
      }),
    { arbitrary: { runs: 100 } },
  );
});
