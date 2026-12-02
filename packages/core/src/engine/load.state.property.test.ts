import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { intBetween, shuffled } from "../property.test-utils.ts";
import { memory } from "../memory.ts";
import type { MemoryDestination } from "../memory.ts";
import { createPipeline } from "../pipeline.ts";
import { defineResource } from "../resource.ts";
import type { Resource } from "../resource.ts";
import { StateJson } from "../state.ts";

const Records = Schema.Array(
  Schema.Struct({ id: intBetween(0, 3), cursor: intBetween(0, 9) }),
).check(Schema.isMaxLength(4));

const Scenario = Schema.Struct({
  resources: Schema.Array(
    Schema.Struct({ name: Schema.Literals(["issues", "pulls"]), records: Records }),
  ).check(Schema.isBetweenLength(2, 4)),
  otherOrder: Schema.Array(intBetween(0, 99)).check(Schema.isMinLength(1)),
});

const PIPELINE = "trackers";

const decodeState = Schema.decodeUnknownSync(StateJson);

const storedState = async (destination: MemoryDestination) => {
  const connection = await destination.connect();
  const raw = await connection.readState(PIPELINE, new AbortController().signal);

  await connection.close();

  return raw === undefined ? undefined : decodeState(raw);
};

const entryOf = (state: Awaited<ReturnType<typeof storedState>>, table: string) => ({
  resource: state?.resources[table],
  table: state?.tables[table],
});

const seeded = defineResource({
  name: "seeded",
  incremental: { field: "cursor" },
  load: () => [{ id: 0, cursor: 5 }],
});

const runInOrder = async (resources: ReadonlyArray<Resource>) => {
  const destination = memory();
  const pipeline = createPipeline({ name: PIPELINE, destination });
  const othersBefore: Array<ReturnType<typeof entryOf>> = [];
  const othersAfter: Array<ReturnType<typeof entryOf>> = [];
  const reruns: Array<number | undefined> = [];

  await pipeline.run(seeded);

  for (const resource of resources) {
    const others = [seeded, ...resources].filter((other) => other !== resource);
    const before = await storedState(destination);

    await pipeline.run(resource);

    const after = await storedState(destination);

    othersBefore.push(...others.map((other) => entryOf(before, other.tableName)));
    othersAfter.push(...others.map((other) => entryOf(after, other.tableName)));
  }

  for (const resource of resources) {
    reruns.push((await pipeline.run(resource)).resources[0]?.rowCount);
  }

  return { state: await storedState(destination), othersBefore, othersAfter, reruns };
};

describe("per-resource state in a shared pipeline", () => {
  it.effect.prop(
    "never changes another resource's entry, ends in the same state in any run order, and keeps every cursor",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const resources = scenario.resources.map(({ name, records }, index) =>
          defineResource({
            name,
            tableName: `${name}_${index}`,
            incremental: { field: "cursor" },
            load: () => records,
          }),
        );

        const inOrder = yield* Effect.promise(() => runInOrder(resources));
        const reordered = yield* Effect.promise(() =>
          runInOrder(shuffled(resources, scenario.otherOrder)),
        );

        expect(inOrder.othersAfter).toStrictEqual(inOrder.othersBefore);
        expect(reordered.state).toStrictEqual(inOrder.state);
        expect(inOrder.reruns).toStrictEqual(resources.map(() => 0));
      }),
    { arbitrary: { runs: 60 } },
  );
});
