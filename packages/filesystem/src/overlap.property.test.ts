import { datatap, resource } from "@datatap/core";
import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { BACKENDS } from "./backends.test-utils.ts";
import { filesystem } from "./filesystem.ts";
import { manifestOf, readTable } from "./filesystem.test-utils.ts";
import { outcome, signalingClaim } from "./overlap.test-utils.ts";
import { listAll } from "./storage.ts";
import type { Storage } from "./storage.ts";

const Item = Schema.Struct({
  id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  value: Schema.Literals(["a", "b", "c"]),
});

type Item = typeof Item.Type;

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  seed: Schema.Array(Item),
  held: Schema.NonEmptyArray(Item),
  other: Schema.NonEmptyArray(Item),
});

type Scenario = typeof Scenario.Type;

const items = (
  write: TableSchema["writeDisposition"],
  load: () => AsyncIterable<Item> | ReadonlyArray<Item>,
) =>
  write === "merge"
    ? resource("items", { write, primaryKey: "id", load })
    : resource("items", { write, load });

const lastPerId = (rows: ReadonlyArray<Item>) => [
  ...new Map(rows.map((row) => [row.id, row])).values(),
];

const expectedRows = ({ write, seed, other }: Scenario) => {
  switch (write) {
    case "append":
      return [...seed, ...other];
    case "replace":
      return [...other];
    case "merge":
      return lastPerId([...seed, ...other]);
  }
};

type StoredRow = Readonly<Record<string, string | number | boolean | null>>;

const sorted = (rows: ReadonlyArray<StoredRow>) =>
  rows.toSorted(
    (left, right) =>
      Number(left["id"]) - Number(right["id"]) ||
      String(left["value"]).localeCompare(String(right["value"])),
  );

const tap = (target: Storage, batchSize?: number) =>
  datatap({ destination: filesystem({ storage: target, format: "jsonl" }), batchSize });

const runOverlap = async (storage: Storage, scenario: Scenario) => {
  await tap(storage).run(items(scenario.write, () => scenario.seed.map((row) => ({ ...row }))));

  const claimed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = outcome(
    tap(signalingClaim(storage, "items", claimed), 1).run(
      items(scenario.write, async function* () {
        yield* scenario.held.map((row) => ({ ...row }));
        await release.promise;
      }),
    ),
  );

  await claimed.promise;
  const second = await outcome(
    tap(storage).run(items(scenario.write, () => scenario.other.map((row) => ({ ...row })))),
  );
  release.resolve();

  return {
    first: (await first).split(":")[0],
    second,
    rows: sorted(await readTable(storage, "items", "jsonl")),
    files: (await listAll(storage.list("items/"))).map((object) => object.key).toSorted(),
    manifest: (await manifestOf(storage, "items"))?.files.toSorted() ?? [],
  };
};

describe.each(BACKENDS)("overlapping runs on $name", (backend) => {
  it.effect.prop(
    "commit only the run that commits first, and leave only the files its state lists",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const storage = yield* backend.open;
        const { manifest, ...stored } = yield* Effect.promise(() => runOverlap(storage, scenario));

        expect(stored).toStrictEqual({
          first: "transient",
          second: "committed",
          rows: sorted(expectedRows(scenario).map(({ id, value }) => ({ id, value }))),
          files: manifest,
        });
      }).pipe(Effect.scoped),
    { arbitrary: { runs: backend.runs }, timeout: 120_000 },
  );
});
