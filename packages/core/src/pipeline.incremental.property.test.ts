import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { intBetween, shuffled, spellEpochMicros, Spelling } from "./property.test-utils.ts";
import { memory } from "./memory.ts";
import type { MemoryDestination } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import type { ResourceContext } from "./resource.ts";

const Update = Schema.Struct({
  id: intBetween(0, 4),
  advanceMillis: Schema.Literals([0, 1, 500, 1000, 3_600_000]),
  spelling: Spelling,
  payload: intBetween(0, 99),
});

const Delivery = Schema.Struct({
  order: Schema.Array(intBetween(0, 99)).check(Schema.isMaxLength(8)),
  pageSizes: Schema.Array(intBetween(1, 3)).check(Schema.isBetweenLength(1, 4)),
});

type Delivery = typeof Delivery.Type;

const Scenario = Schema.Struct({
  rounds: Schema.Array(
    Schema.Struct({
      updates: Schema.Array(Update).check(Schema.isMaxLength(6)),
      delivery: Delivery,
    }),
  ).check(Schema.isBetweenLength(1, 4)),
  rerun: Delivery,
  batchSize: intBetween(1, 4),
});

interface StoredItem {
  readonly id: number;
  readonly cursor: string;
  readonly payload: number;
}

interface SourceItem extends StoredItem {
  readonly millis: number;
}

const START_MILLIS = Date.UTC(2026, 10, 1, 5, 30);

const paged = <A>(items: ReadonlyArray<A>, pageSizes: ReadonlyArray<number>) => {
  const pages: Array<ReadonlyArray<A>> = [];
  let offset = 0;

  while (offset < items.length) {
    const size = pageSizes[pages.length % pageSizes.length] ?? 1;

    pages.push(items.slice(offset, offset + size));
    offset += size;
  }

  return pages;
};

const makeApi = () => {
  const items = new Map<number, SourceItem>();
  let clock = START_MILLIS;

  const apply = (update: typeof Update.Type) => {
    const at = clock + update.advanceMillis;
    const millis = items.get(update.id)?.millis === at ? at + 1 : at;

    clock = millis;
    items.set(update.id, {
      id: update.id,
      cursor: spellEpochMicros(millis * 1000, update.spelling),
      payload: update.payload,
      millis,
    });
  };

  const since = (context: ResourceContext, delivery: Delivery) => {
    const lastValue = context.lastValue;
    const updatedSince = [...items.values()].flatMap(({ millis, ...item }): Array<StoredItem> =>
      lastValue === undefined || millis >= Date.parse(String(lastValue)) ? [item] : [],
    );

    return paged(shuffled(updatedSince, delivery.order), delivery.pageSizes);
  };

  const current = () =>
    [...items.values()]
      .map(({ millis: _millis, ...item }): StoredItem => item)
      .toSorted((left, right) => left.id - right.id);

  return { apply, since, current };
};

const storedItems = (destination: MemoryDestination) =>
  destination.tables().some(({ name }) => name === "items")
    ? destination
        .rows("items")
        .map(({ id, cursor, payload }) => ({ id, cursor, payload }))
        .toSorted((left, right) => Number(left.id) - Number(right.id))
    : [];

describe("incremental merge sync through memory()", () => {
  it.effect.prop(
    "stores each key once with its latest version after every run, whatever the order and paging, and a rerun loads nothing",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const api = makeApi();
        const destination = memory();
        const pipeline = createPipeline({
          name: "sync",
          destination,
          batchSize: scenario.batchSize,
        });
        let delivery: Delivery = scenario.rerun;
        const items = defineResource({
          name: "items",
          write: "merge",
          primaryKey: "id",
          incremental: { field: "cursor" },
          load: (context) => api.since(context, delivery),
        });

        for (const round of scenario.rounds) {
          round.updates.forEach(api.apply);
          delivery = round.delivery;
          yield* Effect.promise(() => pipeline.run(items));

          expect(storedItems(destination)).toStrictEqual(api.current());
        }

        delivery = scenario.rerun;
        const rerun = yield* Effect.promise(() => pipeline.run(items));

        expect(rerun.resources.map(({ rowCount }) => rowCount)).toStrictEqual([0]);
        expect(storedItems(destination)).toStrictEqual(api.current());
      }),
    { arbitrary: { runs: 60 } },
  );
});
