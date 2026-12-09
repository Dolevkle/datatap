import { datatap, memory, resource } from "@datatap/core";
import type { Destination, MemoryDestination, Resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { inject } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, select, withPool } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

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

const SameTable = Schema.Struct({ first: ResourceSpec, second: ResourceSpec });

type ResourceSpec = typeof ResourceSpec.Type;

const TABLES = ["held", "other"];

const SHARED = "shared";

const makeResource = (spec: ResourceSpec, table: string, beforeFirstRecord: () => Promise<void>) =>
  resource(spec.name, {
    table,
    write: spec.write,
    cursor: { field: "cursor" },
    async *load() {
      await beforeFirstRecord();
      yield* spec.records;
    },
  });

const stateOf = async (destination: Destination, tables: ReadonlyArray<string>) => {
  const connection = await destination.connect();
  const states = new Map<string, unknown>();

  for (const table of tables) {
    const state = await connection.readState(table, new AbortController().signal);
    const parsed: unknown = state === undefined ? undefined : JSON.parse(state);

    states.set(table, parsed);
  }

  await connection.close();

  return Object.fromEntries(states);
};

const runOneAfterAnother = async (resources: ReadonlyArray<Resource>) => {
  const destination = memory();
  const tap = datatap({ destination });

  for (const resource of resources) {
    await tap.run(resource);
  }

  return destination;
};

const byIdThenCursor = (rows: ReadonlyArray<{ readonly id: number; readonly cursor: number }>) =>
  rows.toSorted((left, right) => left.id - right.id || left.cursor - right.cursor);

const memoryRowsOf = (destination: MemoryDestination, table: string) =>
  byIdThenCursor(
    destination.tables().some(({ name }) => name === table)
      ? destination
          .rows(table)
          .map((row) => ({ id: Number(row["id"]), cursor: Number(row["cursor"]) }))
      : [],
  );

const mysqlRowsOf = (database: string, table: string) =>
  withPool(mysqlUrl, async (pool) => {
    const found = await select(
      pool,
      "SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
      [database, table],
    );

    if (found.length === 0) {
      return [];
    }

    const rows = await select(
      pool,
      `SELECT CAST(id AS CHAR) AS id, CAST(\`cursor\` AS CHAR) AS \`cursor\` FROM ${quoted(database)}.${quoted(table)}`,
    );

    return byIdThenCursor(
      rows.map((row) => ({ id: Number(row["id"]), cursor: Number(row["cursor"]) })),
    );
  });

describe("two overlapping runs on MySQL", () => {
  it.effect.prop(
    "store the same state as the same runs one after another, and each keeps its cursor",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const destination = mysql({ uri: mysqlUrl, database: freshName("prop") });
        const tap = datatap({ destination });
        const heldStarted = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const held = makeResource(scenario.held, "held", async () => {
          heldStarted.resolve();
          await release.promise;
        });
        const other = makeResource(scenario.other, "other", async () => {});

        const heldRun = tap.run(held);
        await heldStarted.promise;
        await tap.run(other);
        release.resolve();
        await heldRun;

        const overlapped = await stateOf(destination, TABLES);
        const reruns = [
          (await tap.run(held)).resources[0]?.rowCount,
          (await tap.run(other)).resources[0]?.rowCount,
        ];

        expect({ state: overlapped, reruns }).toStrictEqual({
          state: await stateOf(await runOneAfterAnother([other, held]), TABLES),
          reruns: [0, 0],
        });
      }),
    { arbitrary: { runs: 10 } },
  );
});

describe("a run that opens its transaction before another run on the same table commits", () => {
  it.effect.prop(
    "claims the state that run committed, so both store what they store one after another",
    [SameTable],
    ([scenario]) =>
      Effect.promise(async () => {
        const database = freshName("prop");
        const destination = mysql({ uri: mysqlUrl, database });
        const tap = datatap({ destination });
        const secondOpened = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const first = makeResource(scenario.first, SHARED, async () => {});
        const second = makeResource(scenario.second, SHARED, async () => {
          secondOpened.resolve();
          await release.promise;
        });

        const secondRun = tap.run(second);
        await secondOpened.promise;
        await tap.run(first);
        release.resolve();
        await secondRun;

        const reference = await runOneAfterAnother([first, second]);

        expect({
          state: await stateOf(destination, [SHARED]),
          rows: await mysqlRowsOf(database, SHARED),
        }).toStrictEqual({
          state: await stateOf(reference, [SHARED]),
          rows: memoryRowsOf(reference, SHARED),
        });
      }),
    { arbitrary: { runs: 10 } },
  );
});
