import { createPipeline, defineResource, memory } from "@datatap/core";
import type { Destination, Resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { inject } from "vite-plus/test";

import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

const Records = Schema.Array(
  Schema.Struct({
    id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
    cursor: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
  }),
).check(Schema.isMaxLength(4));

const ResourceSpec = Schema.Struct({
  name: Schema.Literals(["events", "catalog"]),
  write: Schema.Literals(["append", "replace"]),
  records: Records,
});

const Scenario = Schema.Struct({ held: ResourceSpec, other: ResourceSpec });

type ResourceSpec = typeof ResourceSpec.Type;

const PIPELINE = "shop";

const makeResource = (spec: ResourceSpec, table: string, beforeFirstRecord: () => Promise<void>) =>
  defineResource({
    name: spec.name,
    tableName: table,
    write: spec.write,
    incremental: { field: "cursor" },
    async *load() {
      await beforeFirstRecord();
      yield* spec.records;
    },
  });

const stateOf = async (destination: Destination) => {
  const connection = await destination.connect();
  const state = await connection.readState(PIPELINE, new AbortController().signal);

  await connection.close();

  const parsed: unknown = state === undefined ? undefined : JSON.parse(state);

  return parsed;
};

const runOneAfterAnother = async (resources: ReadonlyArray<Resource>) => {
  const destination = memory();
  const pipeline = createPipeline({ name: PIPELINE, destination });

  for (const resource of resources) {
    await pipeline.run(resource);
  }

  return stateOf(destination);
};

describe("two overlapping runs of one pipeline on Postgres", () => {
  it.effect.prop(
    "store the same state as the same runs one after another, and each keeps its cursor",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const destination = postgres({
          connectionString: databaseUrl,
          schema: `prop_${crypto.randomUUID().replaceAll("-", "")}`,
        });
        const pipeline = createPipeline({ name: PIPELINE, destination });
        const heldStarted = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const held = makeResource(scenario.held, "held", async () => {
          heldStarted.resolve();
          await release.promise;
        });
        const other = makeResource(scenario.other, "other", async () => {});

        const heldRun = pipeline.run(held);
        await heldStarted.promise;
        await pipeline.run(other);
        release.resolve();
        await heldRun;

        const overlapped = await stateOf(destination);
        const reruns = [
          (await pipeline.run(held)).resources[0]?.rowCount,
          (await pipeline.run(other)).resources[0]?.rowCount,
        ];

        expect({ state: overlapped, reruns }).toStrictEqual({
          state: await runOneAfterAnother([other, held]),
          reruns: [0, 0],
        });
      }),
    { arbitrary: { runs: 15 } },
  );
});
