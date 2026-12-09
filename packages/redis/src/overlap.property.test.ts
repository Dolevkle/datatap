import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { StateConflict } from "./failures.ts";
import { redis } from "./redis.ts";
import { freshPrefix, snapshot, sharedClient } from "./redis.test-utils.ts";
import {
  Batches,
  cached,
  commitRound,
  settled,
  signal,
  stageWrites,
  tableOf,
  WriteMode,
} from "./transactions.test-utils.ts";

const Race = Schema.Struct({
  write: WriteMode,
  seed: Batches,
  first: Batches,
  second: Batches,
  loserRollsBack: Schema.Boolean,
});

describe("two Redis transactions that claim one table before either commits", () => {
  const client = sharedClient();

  it.effect.prop(
    "commit only the first to reach its commit, fail the other as a conflict, and leave no staged rows",
    [Race],
    ([{ write, seed, first, second, loserRollsBack }]) =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("race");
        const table = tableOf("items", write);
        const destination = redis({ client, keyPrefix });

        await commitRound(destination, table, false, seed, "seed");

        const connection = await destination.connect();
        const winner = await stageWrites(connection, table, true, first, "winner");
        const loser = await stageWrites(connection, table, true, second, "loser");
        const outcomes = [
          await settled(winner.commit(signal)),
          await settled(loser.commit(signal)),
        ];

        if (loserRollsBack) {
          await loser.rollback();
        }

        await connection.close();

        const rows = cached("items", write, cached("items", write, {}, seed), first);

        expect({ outcomes, stored: await snapshot(client, keyPrefix) }).toStrictEqual({
          outcomes: [
            "committed",
            new StateConflict({
              table: "items",
              message: "Another run committed version 2 of items first.",
            }),
          ],
          stored: {
            rows,
            expiring: [],
            tables: { items: { version: 2, state: "winner", keys: Object.keys(rows) } },
            staged: [],
          },
        });
      }),
    { arbitrary: { runs: 12 } },
  );
});
