import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type { RedisReply } from "./client.ts";
import { CommitOutcomeUnknown, StateConflict } from "./failures.ts";
import { redis } from "./redis.ts";
import { freshPrefix, intercepting, snapshot, sharedClient } from "./redis.test-utils.ts";
import {
  Batches,
  cached,
  Gone,
  commitRound,
  isCommit,
  settled,
  signal,
  stageWrites,
  tableOf,
  WriteMode,
} from "./transactions.test-utils.ts";

type Send = () => Promise<RedisReply>;

type Round = "first" | "second";

interface Interleaving {
  readonly name: string;
  readonly sends: ReadonlyArray<(run: Send, other: () => Promise<void>) => Promise<RedisReply>>;
  readonly outcome: "committed" | StateConflict | CommitOutcomeUnknown;
  readonly landed: ReadonlyArray<Round>;
}

const reset = () => Promise.reject(new Error("connection reset"));

const lands: Interleaving["sends"][number] = (run) => run();

const lost: Interleaving["sends"][number] = async (run) => {
  await run();

  return reset();
};

const afterOther: Interleaving["sends"][number] = async (run, other) => {
  await other();

  return run();
};

const unknown = (reason: string) =>
  new CommitOutcomeUnknown({
    table: "items",
    message: `Redis did not confirm the commit of items: Error: connection reset, ${reason}`,
  });

const INTERLEAVINGS: ReadonlyArray<Interleaving> = [
  {
    name: "after another run committed",
    sends: [afterOther],
    outcome: new StateConflict({
      table: "items",
      message: "Another run committed version 2 of items first.",
    }),
    landed: ["second"],
  },
  {
    name: "and loses the reply",
    sends: [lost, lands],
    outcome: "committed",
    landed: ["first"],
  },
  {
    name: "on a connection that fails once before the script runs",
    sends: [reset, lands],
    outcome: "committed",
    landed: ["first"],
  },
  {
    name: "and loses the reply, and another run commits before the resend",
    sends: [lost, afterOther],
    outcome: unknown("and another run committed before the resend."),
    landed: ["first", "second"],
  },
  {
    name: "on a connection that fails once, and another run commits before the resend",
    sends: [reset, afterOther],
    outcome: unknown("and another run committed before the resend."),
    landed: ["second"],
  },
  {
    name: "on a connection that fails twice",
    sends: [reset, reset],
    outcome: unknown("then Error: connection reset"),
    landed: [],
  },
];

const Rounds = Schema.Struct({
  write: WriteMode,
  seed: Batches,
  first: Batches,
  second: Batches,
  gone: Gone,
});

describe.each(INTERLEAVINGS)("a run that sends its commit $name", ({ sends, outcome, landed }) => {
  const client = sharedClient();

  it.effect.prop(
    "reports what happened to its rows, sends the commit at most twice, and leaves no staged rows",
    [Rounds],
    ([{ write, seed, first, second, gone }]) =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("inter");
        const table = tableOf("items", write);
        const plain = redis({ client, keyPrefix });
        const other = () => commitRound(plain, table, true, second, "second");
        let sent = 0;

        await commitRound(plain, table, false, seed, "seed");

        const connection = await redis({
          client: intercepting(client, (args, run) => {
            if (!isCommit(args)) {
              return run();
            }

            sent += 1;

            return (sends[sent - 1] ?? lands)(run, other);
          }),
          keyPrefix,
        }).connect();
        const removed = write === "merge" ? gone : [];
        const transaction = await stageWrites(connection, table, true, first, "first", removed);
        const reported = await settled(transaction.commit(signal));

        await connection.close();

        const batches = { first, second };
        const rows = landed.reduce(
          (current, round) =>
            cached("items", write, current, batches[round], round === "first" ? removed : []),
          cached("items", write, {}, seed),
        );

        expect({ reported, sent, stored: await snapshot(client, keyPrefix) }).toStrictEqual({
          reported: outcome,
          sent: sends.length,
          stored: {
            rows,
            expiring: [],
            tables: {
              items: {
                version: 1 + landed.length,
                state: landed.at(-1) ?? "seed",
                keys: Object.keys(rows),
              },
            },
            staged: [],
          },
        });
      }),
    { arbitrary: { runs: 8 } },
  );
});
