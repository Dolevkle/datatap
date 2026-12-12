import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import {
  Batches,
  commitRound,
  folded,
  readItems,
  sorted,
  tableOf,
} from "./transactions.test-utils.ts";
import type { Item } from "./transactions.test-utils.ts";

const Reset = Schema.Struct({
  before: Schema.Array(Batches).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  after: Batches,
});

describe("a merge table whose state markers were dropped", () => {
  const database = useDatabase();

  it.effect.prop(
    "shows the next run's upserts and deletes over the rows the earlier runs left",
    [Reset],
    ([{ before, after }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("reset"), "merge");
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

        await commitRound(destination(), table, false, after, "after");

        expect(await readItems(client, table)).toStrictEqual(sorted(folded("merge", left, after)));
      }),
    { arbitrary: { runs: 6 } },
  );
});
