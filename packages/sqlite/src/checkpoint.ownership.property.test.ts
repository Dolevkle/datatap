import { RunError, datatap, position, resource } from "@datatap/core";
import type { LoadResult, ResourceContext } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { DatabaseSync } from "node:sqlite";

import { sqlite } from "./sqlite.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Record = Schema.Struct({ id: intBetween(0, 5), cursor: intBetween(0, 20) });

type Record = typeof Record.Type;

type Item = Record | "position";

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "merge"]),
  incremental: Schema.Literals(["cursor", "none"]),
  batchSize: intBetween(1, 3),
  rest: Schema.Array(Schema.Union([Record, Schema.Literal("position")])).check(
    Schema.isMaxLength(10),
  ),
  takeover: intBetween(0, 9),
  by: Schema.Literals(["a resumed run", "a restarted run that crashed"]),
});

const checkpointsOf = (items: ReadonlyArray<Item>, batchSize: number) => {
  const checkpoints: Array<number> = [];
  let rows = 0;

  for (const [index, item] of items.entries()) {
    if (item !== "position") {
      rows += 1;
    } else if (rows >= batchSize) {
      checkpoints.push(index);
      rows = 0;
    }
  }

  return checkpoints;
};

const recordsOf = (items: ReadonlyArray<Item>) =>
  items.filter((item): item is Record => item !== "position");

const sorted = (rows: ReadonlyArray<object>) =>
  rows
    .map((row) => ({ ...row }))
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

const positional = (items: ReadonlyArray<Item>, beforeItem: (index: number) => Promise<void>) =>
  async function* ({ resumeFrom }: ResourceContext): AsyncGenerator<object> {
    for (let index = Number(resumeFrom ?? 0); index <= items.length; index += 1) {
      await beforeItem(index);

      const item = items[index];

      if (item !== undefined) {
        yield item === "position" ? position(String(index + 1)) : { ...item };
      }
    }
  };

const outcomeOf = (run: Promise<LoadResult>) =>
  run.then(
    (result) => result.resources.map(({ status, rowCount }) => ({ status, rowCount })),
    (error: unknown) => (error instanceof RunError ? error.cause._tag : String(error)),
  );

describe("a run whose table another run took over", () => {
  it.effect.prop(
    "stops partial at its next claim and writes nothing more after the run that took over",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const { batchSize } = scenario;
        const items: ReadonlyArray<Item> = [
          ...Array.from({ length: batchSize }, (_, id) => ({ id, cursor: id })),
          "position",
          ...scenario.rest,
        ];
        const checkpoints = checkpointsOf(items, batchSize);
        const handover = checkpoints[scenario.takeover % checkpoints.length] ?? 0;
        const database = new DatabaseSync(":memory:");
        const tap = datatap({ destination: sqlite({ database }), batchSize });
        const options = {
          primaryKey: "id",
          cursor: scenario.incremental === "cursor" ? { field: "cursor" } : undefined,
        };
        const items_ = (beforeItem: (index: number) => Promise<void>) =>
          scenario.write === "merge"
            ? resource("items", { ...options, write: "merge", load: positional(items, beforeItem) })
            : resource("items", {
                ...options,
                write: "append",
                load: positional(items, beforeItem),
              });
        const restarts = scenario.by === "a restarted run that crashed";
        const takeOver = () =>
          outcomeOf(
            restarts
              ? tap.run(
                  items_(async (index) => {
                    if (index === handover + 1) {
                      throw new Error("The restarted run crashed.");
                    }
                  }),
                  { restart: true },
                )
              : tap.run(items_(async () => {})),
          );
        let other: ReturnType<typeof takeOver> | undefined;

        const first = await outcomeOf(
          tap.run(
            items_(async (index) => {
              if (index === handover + 1) {
                other ??= takeOver();
                await other;
              }
            }),
          ),
        );
        const second = await other;
        const state = database
          .prepare("SELECT state FROM _datatap_state WHERE table_name = 'items'")
          .get();
        const stored = sorted(database.prepare("SELECT id, cursor FROM items").all());

        database.close();

        const records = recordsOf(items);
        const loaded = recordsOf(items.slice(0, handover));
        const kept = restarts ? [...loaded, ...loaded] : records;

        expect({ first, second }).toStrictEqual({
          first: [{ status: "partial", rowCount: loaded.length }],
          second: restarts
            ? "ExtractError"
            : [{ status: "loaded", rowCount: records.length - loaded.length }],
        });
        expect(stored).toStrictEqual(
          sorted(
            scenario.write === "merge"
              ? [...new Map(kept.map((record) => [record.id, record])).values()]
              : kept,
          ),
        );
        expect(JSON.parse(String(state?.["state"])).progress?.position).toBe(
          restarts ? String(handover + 1) : undefined,
        );
      }),
    { arbitrary: { runs: 100 } },
  );
});
