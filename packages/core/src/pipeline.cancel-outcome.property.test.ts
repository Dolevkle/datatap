import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type { Destination, DestinationTransaction } from "./destination.ts";
import { memory } from "./memory.ts";
import type { MemoryDestination } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const CancelPoint = Schema.Literals([
  "before the claim",
  "while locking the resource",
  "while inserting rows",
  "while committing, and the commit completes",
  "while committing, and the commit fails",
  "after the commit",
]);

type CancelPoint = typeof CancelPoint.Type;

const RESOURCES = ["first", "second"] as const;

const ResourceIndex = Schema.Literals([0, 1]);

const committedRowCounts = (inner: MemoryDestination) =>
  Object.fromEntries(inner.tables().map(({ name }) => [name, inner.rows(name).length]));

const StoredCursors = Schema.fromJsonString(
  Schema.Struct({
    resources: Schema.Record(
      Schema.String,
      Schema.Struct({ incremental: Schema.optional(Schema.Unknown) }),
    ),
  }),
);

const committedCursors = async (inner: MemoryDestination, pipeline: string) => {
  const connection = await inner.connect();
  const stored = await connection.readState(pipeline, new AbortController().signal);
  const { resources } = Schema.decodeSync(StoredCursors)(stored ?? '{"resources":{}}');

  return Object.entries(resources)
    .flatMap(([table, entry]) => (entry.incremental === undefined ? [] : [table]))
    .toSorted();
};

const cancelledRun = async (point: CancelPoint, index: number) => {
  const inner = memory();
  const cancel = new AbortController();
  let transactions = 0;

  const cancelsHere = (points: ReadonlyArray<CancelPoint>) =>
    transactions === index + 1 && points.includes(point);

  const cancelling = async <A>(points: ReadonlyArray<CancelPoint>, run: () => Promise<A>) => {
    if (!cancelsHere(points)) {
      return run();
    }

    cancel.abort();
    await Promise.resolve();

    return point === "while committing, and the commit fails"
      ? Promise.reject(new Error("The commit failed."))
      : run();
  };

  const wrap = (transaction: DestinationTransaction): DestinationTransaction => ({
    ...transaction,
    lockResource: (scope, signal) =>
      cancelling(["while locking the resource"], () => transaction.lockResource(scope, signal)),
    insert: (table, rows) =>
      cancelling(["while inserting rows"], () => transaction.insert(table, rows)),
    commit: async (signal) => {
      await cancelling(
        ["while committing, and the commit completes", "while committing, and the commit fails"],
        () => transaction.commit(signal),
      );

      if (cancelsHere(["after the commit"])) {
        cancel.abort();
      }
    },
  });

  const destination: Destination = {
    name: "cancelling",
    connect: async () => {
      const connection = await inner.connect();

      return {
        ...connection,
        begin: async () => {
          transactions += 1;

          return wrap(await connection.begin());
        },
      };
    },
  };

  const resources = RESOURCES.map((name, position) =>
    defineResource({
      name,
      incremental: { field: "id" },
      async *load() {
        if (position === index && point === "before the claim") {
          cancel.abort();
        }

        yield [{ id: 1 }, { id: 2 }];
      },
    }),
  );

  const settled = await createPipeline({ name: "cancelled", destination })
    .run(resources, { signal: cancel.signal })
    .then(
      ({ resources: outcomes }) => ({ kind: "resolved", outcomes }),
      (error: unknown) =>
        error instanceof RunError
          ? { kind: error.kind, outcomes: error.resources }
          : { kind: `not a RunError: ${String(error)}`, outcomes: [] },
    );

  return {
    ...settled,
    rowCounts: committedRowCounts(inner),
    cursors: await committedCursors(inner, "cancelled"),
  };
};

describe("cancelling a run", () => {
  it.effect.prop(
    "reports each resource as what the destination committed, wherever the cancel lands",
    [CancelPoint, ResourceIndex],
    ([point, index]) =>
      Effect.gen(function* () {
        const { kind, outcomes, rowCounts, cursors } = yield* Effect.promise(() =>
          cancelledRun(point, index),
        );
        const loaded = outcomes.flatMap((outcome) =>
          outcome.status === "loaded" ? [outcome] : [],
        );
        const commits =
          point === "after the commit" || point === "while committing, and the commit completes";
        const loadedCount = index + (commits ? 1 : 0);

        expect(
          Object.fromEntries(loaded.map((outcome) => [outcome.table, outcome.rowCount])),
        ).toStrictEqual(rowCounts);
        expect(loaded.map((outcome) => outcome.table).toSorted()).toStrictEqual(cursors);
        expect(outcomes.map((outcome) => outcome.status)).toStrictEqual(
          RESOURCES.map((_name, position) => {
            if (position < loadedCount) {
              return "loaded";
            }

            return position === index ? "failed" : "skipped";
          }),
        );
        expect(kind).toBe(loadedCount === RESOURCES.length ? "resolved" : "cancelled");
      }),
  );
});
