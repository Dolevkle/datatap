import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { intBetween, shuffled } from "../property.test-utils.ts";
import { memory } from "../memory.ts";
import type { MemoryDestination } from "../memory.ts";
import { datatap } from "../datatap.ts";
import { resource } from "../resource.ts";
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

const decodeState = Schema.decodeUnknownSync(StateJson);

const stateOf = async (destination: MemoryDestination, table: string) => {
  const connection = await destination.connect();
  const raw = await connection.readState(table, new AbortController().signal);

  await connection.close();

  return raw === undefined ? undefined : decodeState(raw);
};

const statesOf = async (destination: MemoryDestination, tables: ReadonlyArray<string>) =>
  Promise.all(tables.map(async (table) => [table, await stateOf(destination, table)] as const));

const seeded = resource("seeded", {
  cursor: { field: "cursor" },
  load: () => [{ id: 0, cursor: 5 }],
});

const runInOrder = async (resources: ReadonlyArray<Resource>) => {
  const destination = memory();
  const tap = datatap({ destination });
  const tables = [seeded, ...resources].map(({ table }) => table).toSorted();
  const othersBefore: Array<Awaited<ReturnType<typeof statesOf>>> = [];
  const othersAfter: Array<Awaited<ReturnType<typeof statesOf>>> = [];
  const reruns: Array<number | undefined> = [];

  await tap.run(seeded);

  for (const loaded of resources) {
    const others = tables.filter((table) => table !== loaded.table);

    othersBefore.push(await statesOf(destination, others));
    await tap.run(loaded);
    othersAfter.push(await statesOf(destination, others));
  }

  for (const loaded of resources) {
    reruns.push((await tap.run(loaded)).resources[0]?.rowCount);
  }

  return { state: await statesOf(destination, tables), othersBefore, othersAfter, reruns };
};

describe("per-table state", () => {
  it.effect.prop(
    "never changes another table's state, ends in the same state in any run order, and keeps every cursor",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const resources = scenario.resources.map(({ name, records }, index) =>
          resource(name, {
            table: `${name}_${index}`,
            cursor: { field: "cursor" },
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
