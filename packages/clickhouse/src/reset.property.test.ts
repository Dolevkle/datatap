import type { ClickHouseClient } from "@clickhouse/client";
import type { Destination, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import { clickhouse } from "./clickhouse.ts";
import {
  Batches,
  commitRound,
  folded,
  readItems,
  signal,
  sorted,
  stageWrites,
  tableOf,
} from "./transactions.test-utils.ts";
import type { Item } from "./transactions.test-utils.ts";

const Reset = Schema.Struct({
  before: Schema.Array(Batches).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  after: Batches,
});

const Overtaken = Schema.Struct({
  before: Schema.Array(Batches).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  between: Batches,
  after: Batches,
});

const loadThenReset = async (
  client: ClickHouseClient,
  destination: () => Destination,
  table: TableSchema,
  before: ReadonlyArray<ReadonlyArray<ReadonlyArray<Item>>>,
) => {
  let left: ReadonlyArray<Item> = [];

  for (const [index, batches] of before.entries()) {
    await commitRound(destination(), table, index > 0, batches, `before-${index}`);
    left = folded("merge", left, batches);
  }

  for (const name of await tableNames(client)) {
    if (name.startsWith(`_datatap_state__${table.name}__v`)) {
      await client.command({ query: `DROP TABLE \`${name}\`` });
    }
  }

  return left;
};

describe("a merge table whose state markers were dropped", () => {
  const database = useDatabase();

  it.effect.prop(
    "shows the next run's upserts and deletes over the rows the earlier runs left",
    [Reset],
    ([{ before, after }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("reset"), "merge");
        const left = await loadThenReset(client, destination, table, before);

        await commitRound(destination(), table, false, after, "after");

        expect(await readItems(client, table)).toStrictEqual(sorted(folded("merge", left, after)));
      }),
    { arbitrary: { runs: 6 } },
  );

  it.effect.prop(
    "claims on top of a run that commits while the claim looks for the highest version, and shows both runs in order",
    [Overtaken],
    ([{ before, between, after }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("overtaken"), "merge");
        const left = await loadThenReset(client, destination, table, before);
        let overtake = true;
        const connection = await clickhouse({
          client: {
            command: (params) => client.command(params),
            query: async (params) => {
              if (overtake && params.query.includes("system.columns")) {
                overtake = false;
                await commitRound(destination(), table, false, between, "between");
              }

              return client.query(params);
            },
          },
        }).connect();
        const staged = await stageWrites(connection, table, true, after, "after");

        await staged.transaction.commit(signal);
        await connection.close();

        expect(staged.state).toBe("between");
        expect(await readItems(client, table)).toStrictEqual(
          sorted(folded("merge", folded("merge", left, between), after)),
        );
      }),
    { arbitrary: { runs: 6 } },
  );
});
