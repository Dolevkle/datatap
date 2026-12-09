import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { redis } from "./redis.ts";
import { freshPrefix, snapshot, sharedClient } from "./redis.test-utils.ts";
import {
  Batches,
  cached,
  commitRound,
  signal,
  stageWrites,
  tableOf,
  WriteMode,
} from "./transactions.test-utils.ts";

const Rounds = Schema.Struct({ write: WriteMode, seed: Batches, next: Batches });

describe("a Redis transaction", () => {
  const client = sharedClient();

  it.effect.prop(
    "shows the rows of a commit under one key each, with the state, the version and the index of the table",
    [Rounds],
    ([{ write, seed, next }]) =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("commit");
        const table = tableOf("items", write);
        const destination = redis({ client, keyPrefix });

        await commitRound(destination, table, false, seed, "seed");
        await commitRound(destination, table, true, next, "next");

        const rows = cached("items", write, cached("items", write, {}, seed), next);

        expect(await snapshot(client, keyPrefix)).toStrictEqual({
          rows,
          expiring: [],
          tables: { items: { version: 2, state: "next", keys: Object.keys(rows) } },
          staged: [],
        });
      }),
    { arbitrary: { runs: 12 } },
  );

  it.effect.prop(
    "shows nothing of the batches it staged until it commits, and removes them at a rollback",
    [Rounds],
    ([{ write, seed, next }]) =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("rollback");
        const table = tableOf("items", write);
        const destination = redis({ client, keyPrefix });

        await commitRound(destination, table, false, seed, "seed");

        const rows = cached("items", write, {}, seed);
        const committed = {
          rows,
          expiring: [],
          tables: { items: { version: 1, state: "seed", keys: Object.keys(rows) } },
        };
        const connection = await destination.connect();
        const transaction = await stageWrites(connection, table, true, next, "next");
        const before = await snapshot(client, keyPrefix);

        await transaction.rollback();
        await connection.close();

        expect({ before, after: await snapshot(client, keyPrefix) }).toStrictEqual({
          before: {
            ...committed,
            staged: next.flat().length === 0 ? [] : [cached("items", "replace", {}, next)],
          },
          after: { ...committed, staged: [] },
        });
      }),
    { arbitrary: { runs: 12 } },
  );

  it.effect.prop(
    "writes nothing when it commits without a state",
    [Batches],
    ([batches]) =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("stateless");
        const connection = await redis({ client, keyPrefix }).connect();
        const transaction = await connection.begin();

        await transaction.claim("items", signal);

        for (const batch of batches) {
          await transaction.insert(tableOf("items", "append"), batch);
        }

        await transaction.commit(signal);
        await connection.close();

        expect(await snapshot(client, keyPrefix)).toStrictEqual({
          rows: {},
          expiring: [],
          tables: {},
          staged: [],
        });
      }),
    { arbitrary: { runs: 6 } },
  );
});
