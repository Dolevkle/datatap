import { datatap, memory, resource } from "@datatap/core";
import type { Destination, Row } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { duckdb } from "./duckdb.ts";
import { fileDatabase, memoryDatabase, select } from "./duckdb.test-utils.ts";

const Records = Schema.Array(
  Schema.Struct({
    id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
    cursor: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
  }),
).check(Schema.isMaxLength(4));

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace"]),
  runs: Schema.Array(Records).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  kind: Schema.Literals(["instance", "path"]),
});

const shared = (write: "append" | "replace", records: ReadonlyArray<Row>) =>
  resource("shared", { write, cursor: { field: "cursor" }, load: () => records });

const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
          item,
          ...rest,
        ]),
      );

const byIdThenCursor = (rows: ReadonlyArray<{ readonly id: number; readonly cursor: number }>) =>
  rows.toSorted((left, right) => left.id - right.id || left.cursor - right.cursor);

const parsedState = async (destination: Destination) => {
  const connection = await destination.connect();
  const state = await connection.readState("shared", new AbortController().signal);

  await connection.close();

  const parsed: unknown = state === undefined ? undefined : JSON.parse(state);

  return parsed;
};

const afterOneAnother = async (
  write: "append" | "replace",
  runs: ReadonlyArray<ReadonlyArray<Row>>,
) => {
  const destination = memory();
  const tap = datatap({ destination });

  for (const records of runs) {
    await tap.run(shared(write, records));
  }

  return {
    rows: destination.tables().some(({ name }) => name === "shared")
      ? byIdThenCursor(
          destination
            .rows("shared")
            .map((row) => ({ id: Number(row["id"]), cursor: Number(row["cursor"]) })),
        )
      : [],
    state: await parsedState(destination),
  };
};

describe("overlapping runs of one table on DuckDB", () => {
  it.effect.prop(
    "store what the same runs would store one after another in some order",
    [Scenario],
    ([{ write, runs, kind }]) =>
      Effect.gen(function* () {
        const opened =
          kind === "instance"
            ? yield* memoryDatabase.pipe(
                Effect.map(({ instance, connection }) => ({
                  connection,
                  destination: () => duckdb({ instance }),
                })),
              )
            : yield* fileDatabase.pipe(
                Effect.map(({ path, connection }) => ({
                  connection,
                  destination: () => duckdb({ path }),
                })),
              );
        const settled = yield* Effect.promise(() =>
          Promise.allSettled(
            runs.map((records) =>
              datatap({ destination: opened.destination() }).run(shared(write, records)),
            ),
          ),
        );
        const exists = yield* Effect.promise(() =>
          select(
            opened.connection,
            "SELECT table_name FROM information_schema.tables WHERE table_name = 'shared'",
          ),
        );
        const rows =
          exists.length === 0
            ? []
            : yield* Effect.promise(() =>
                select(opened.connection, 'SELECT id, "cursor" FROM shared'),
              );
        const stored = {
          rows: byIdThenCursor(
            rows.map((row) => ({ id: Number(row["id"]), cursor: Number(row["cursor"]) })),
          ),
          state: yield* Effect.promise(() => parsedState(opened.destination())),
        };
        const sequential = yield* Effect.promise(() =>
          Promise.all(permutations(runs).map((order) => afterOneAnother(write, order))),
        );

        expect(settled.map(({ status }) => status)).toStrictEqual(runs.map(() => "fulfilled"));
        expect(sequential).toContainEqual(stored);
      }),
    { arbitrary: { runs: 30, size: 30 } },
  );
});
