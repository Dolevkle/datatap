import { datatap, resource, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, select, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import { StateConflict } from "./failures.ts";
import {
  Batches,
  folded,
  readItems,
  settled,
  signal,
  sorted,
  stageWrites,
  tableOf,
} from "./transactions.test-utils.ts";

const Race = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  seed: Batches,
  first: Batches,
  second: Batches,
  loserRollsBack: Schema.Boolean,
});

describe("two ClickHouse transactions that claim one table before either commits", () => {
  const database = useDatabase();

  it.effect.prop(
    "commit only the first to reach its commit, fail the other as transient, and leave no stage behind",
    [Race],
    ([{ write, seed, first, second, loserRollsBack }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("race"), write);
        const connection = await destination().connect();
        const prepared = await stageWrites(connection, table, false, seed, "seed");

        await prepared.transaction.commit(signal);

        const winner = await stageWrites(connection, table, true, first, "winner");
        const loser = await stageWrites(connection, table, true, second, "loser");

        expect(await settled(winner.transaction.commit(signal))).toBe("committed");

        const failure = await settled(loser.transaction.commit(signal));

        expect(failure).toBeInstanceOf(StateConflict);
        expect(failure).toMatchObject({ kind: "transient" });

        if (loserRollsBack) {
          await loser.transaction.rollback();
        }

        expect(await connection.readState(table.name, signal)).toBe("winner");
        expect(await readItems(client, table)).toStrictEqual(
          sorted(folded(write, folded(write, [], seed), first)),
        );

        const next = await stageWrites(connection, table, true, [], "next");

        await next.transaction.rollback();
        await connection.close();

        expect(
          (await tableNames(client)).filter(
            (name) => name.startsWith("_datatap_stage__") && name.includes(table.name),
          ),
        ).toStrictEqual([]);
      }),
    { arbitrary: { runs: 8 } },
  );
});

const Runs = Schema.Struct({
  write: Schema.Literals(["append", "merge"]),
  sizes: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(3),
  ),
});

describe("concurrent runs of one table", () => {
  const database = useDatabase();

  it.effect.prop(
    "each either commits its rows or fails as transient, and the table holds exactly the committed rows",
    [Runs],
    ([{ write, sizes }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const name = freshName("shared");
        const records = sizes.map((size, run) =>
          Array.from({ length: size }, (_, index) => ({ id: run * 10 + index, run })),
        );
        const outcomes = await Promise.all(
          records.map((rows) =>
            datatap({ destination: destination() })
              .run(
                write === "merge"
                  ? resource(name, { write, primaryKey: "id", load: () => rows })
                  : resource(name, { write, load: () => rows }),
              )
              .then(
                () => "committed",
                (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
              ),
          ),
        );
        const committed = records.flatMap((rows, run) =>
          outcomes[run] === "committed" ? rows : [],
        );
        const stored = (await tableNames(client)).includes(name)
          ? (
              await select(client, `SELECT id FROM \`${name}\`${write === "merge" ? " FINAL" : ""}`)
            ).map((row) => Number(row["id"]))
          : [];

        expect(
          outcomes.every((outcome) => outcome === "committed" || outcome === "transient"),
        ).toBe(true);
        expect(outcomes).toContain("committed");
        expect(stored.toSorted((left, right) => left - right)).toStrictEqual(
          committed.map(({ id }) => id).toSorted((left, right) => left - right),
        );
      }),
    { arbitrary: { runs: 8 } },
  );
});
