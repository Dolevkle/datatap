import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import { createMarker } from "./marker.ts";
import { markerName } from "./names.ts";
import {
  Batches,
  folded,
  readItems,
  signal,
  sorted,
  stageWrites,
  tableOf,
} from "./transactions.test-utils.ts";

const Crash = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  seed: Batches,
  lost: Batches,
  point: Schema.Literals(["before-marker", "after-marker"]),
  settlers: Schema.Literals([1, 2, 3]),
});

describe("a run that dies while it commits", () => {
  const database = useDatabase();

  it.effect.prop(
    "leaves the table as it was before the marker, and applies the recorded commit exactly once after it",
    [Crash],
    ([{ write, seed, lost, point, settlers }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("crash"), write);
        const connection = await destination().connect();
        const prepared = await stageWrites(connection, table, false, seed, "seed");

        await prepared.transaction.commit(signal);

        const dying = await stageWrites(connection, table, true, lost, "lost");
        const stage = (await tableNames(client)).find((name) =>
          name.startsWith(`_datatap_stage__${table.name}__v2__`),
        );
        expect(stage !== undefined).toBe(write === "replace" || lost.length > 0);

        const committed = folded(write, [], seed);
        const recovered = folded(write, committed, lost);

        if (point === "after-marker") {
          await client.command({
            query: createMarker(
              markerName(table.name, 2),
              stage === undefined
                ? { state: "lost" }
                : { state: "lost", pending: { stage, truncate: write === "replace" } },
            ),
          });
        }

        expect(await connection.readState(table.name, signal)).toBe(
          point === "after-marker" ? "lost" : "seed",
        );
        expect(await readItems(client, table)).toStrictEqual(sorted(committed));
        expect(dying.state).toBe("seed");

        await Promise.all(
          Array.from({ length: settlers }, async () => {
            const settler = await destination().connect();
            const transaction = await settler.begin();

            expect(await transaction.claim(table.name, signal)).toBe(
              point === "after-marker" ? "lost" : "seed",
            );
            await transaction.rollback();
            await settler.close();
          }),
        );
        const final = point === "after-marker" ? recovered : committed;

        expect(await readItems(client, table)).toStrictEqual(sorted(final));
        expect((await tableNames(client)).includes(stage ?? "")).toBe(
          stage !== undefined && point === "before-marker",
        );

        const next = await stageWrites(connection, table, true, [], "next");

        await next.transaction.commit(signal);

        expect(
          (await tableNames(client)).filter((name) =>
            name.startsWith(`_datatap_stage__${table.name}__`),
          ),
        ).toStrictEqual([]);

        const last = await stageWrites(connection, table, true, [], "last");

        await last.transaction.rollback();
        await connection.close();

        expect((await tableNames(client)).includes(stage ?? "")).toBe(false);
        expect(await readItems(client, table)).toStrictEqual(sorted(folded(write, final, [])));
      }),
    { arbitrary: { runs: 6 } },
  );
});
