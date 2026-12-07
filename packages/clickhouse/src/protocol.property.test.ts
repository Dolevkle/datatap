import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import {
  Batches,
  folded,
  readItems,
  sorted,
  stageWrites,
  tableOf,
} from "./transactions.test-utils.ts";
import type { Item } from "./transactions.test-utils.ts";

const Round = Schema.Struct({
  batches: Batches,
  outcome: Schema.Literals(["commit", "rollback", "abandon"]),
});

const Sequence = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  rounds: Schema.Array(Round).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});

describe("a ClickHouse transaction", () => {
  const database = useDatabase();

  it.effect.prop(
    "leaves the table equal to the committed transactions, and a rolled back or abandoned one changes nothing",
    [Sequence],
    ([{ write, rounds }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("seq"), write);
        const connection = await destination().connect();
        let committed: ReadonlyArray<Item> = [];
        let state: string | undefined;

        for (const [index, round] of rounds.entries()) {
          const next = `state-${index}`;
          const staged = await stageWrites(
            connection,
            table,
            state !== undefined,
            round.batches,
            next,
          );

          expect(staged.state).toBe(state);

          if (round.outcome === "commit") {
            await staged.transaction.commit(new AbortController().signal);
            committed = folded(write, committed, round.batches);
            state = next;
          } else if (round.outcome === "rollback") {
            await staged.transaction.rollback();
          }

          expect(await connection.readState(table.name, new AbortController().signal)).toBe(state);
          expect(state === undefined ? [] : await readItems(client, table)).toStrictEqual(
            sorted(committed),
          );
        }

        await connection.close();

        const names = await tableNames(client);
        const stages = names.filter(
          (name) => name.startsWith("_datatap_stage__") && name.includes(table.name),
        );
        const abandoned = rounds.filter((round) => round.outcome === "abandon").length;

        expect(stages.length).toBeLessThanOrEqual(abandoned);
      }),
    { arbitrary: { runs: 20 } },
  );
});
