import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { intBetween } from "./property.test-utils.ts";
import type { Row } from "./destination.ts";
import { memory } from "./memory.ts";
import type { MemoryDestination } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const Records = Schema.Array(
  Schema.Struct({
    id: intBetween(0, 5),
    cursor: intBetween(0, 20),
    note: Schema.optionalKey(Schema.Union([Schema.Literals(["a", "b"]), intBetween(0, 3)])),
  }),
).check(Schema.isMaxLength(6));

const Failure = Schema.Struct({
  at: intBetween(0, 6),
  kind: Schema.Literals(["source-throws", "invalid-record"]),
});

type Failure = typeof Failure.Type;

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  incremental: Schema.Literals(["cursor", "none"]),
  batchSize: intBetween(1, 3),
  seed: Records,
  next: Records,
  failure: Failure,
});

type Scenario = typeof Scenario.Type;

const LOAD_ID = "_datatap_load_id";

const withoutLoadId = ({ [LOAD_ID]: _loadId, ...row }: Row) => row;

const snapshot = async (destination: MemoryDestination) => {
  const connection = await destination.connect();
  const state = await connection.readState("atomic", new AbortController().signal);

  await connection.close();

  return {
    state,
    tables: destination.tables(),
    rows: Object.fromEntries(
      destination.tables().map(({ name }) => [name, destination.rows(name).map(withoutLoadId)]),
    ),
  };
};

const INVALID_RECORD = { id: 0, cursor: 21, [LOAD_ID]: "taken" };

function* failingAt(items: ReadonlyArray<object>, failure: Failure | undefined) {
  for (const [index, item] of [...items, undefined].entries()) {
    if (index === failure?.at) {
      if (failure.kind === "source-throws") {
        throw new Error(`The source failed at record ${index}.`);
      }

      yield INVALID_RECORD;
    }

    if (item !== undefined) {
      yield item;
    }
  }
}

const makeResource = (
  write: Scenario["write"],
  incremental: Scenario["incremental"],
  load: () => Iterable<object>,
) => {
  const options = {
    name: "items",
    primaryKey: "id",
    incremental: incremental === "cursor" ? { field: "cursor" } : undefined,
    load,
  };

  return write === "merge"
    ? defineResource({ ...options, write })
    : defineResource({ ...options, write });
};

describe("a failed run", () => {
  it.effect.prop(
    "leaves the stored rows, schema and state as they were, and a rerun matches a run that never failed",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const { seed, next } = scenario;
        const failure = { ...scenario.failure, at: Math.min(scenario.failure.at, next.length) };
        const runAll = (destination: MemoryDestination, failed: Failure | undefined) => {
          const pipeline = createPipeline({
            name: "atomic",
            destination,
            batchSize: scenario.batchSize,
          });
          const resource = (items: ReadonlyArray<object>, failing: Failure | undefined) =>
            makeResource(scenario.write, scenario.incremental, () => failingAt(items, failing));

          return { seed: resource(seed, undefined), next: resource(next, failed), pipeline };
        };

        const failing = memory();
        const run = runAll(failing, failure);
        yield* Effect.promise(() => run.pipeline.run(run.seed));
        const before = yield* Effect.promise(() => snapshot(failing));
        const outcome = yield* Effect.promise(() =>
          run.pipeline.run(run.next).then(
            () => "loaded",
            (error: unknown) => (error instanceof RunError ? error.cause._tag : String(error)),
          ),
        );
        const afterFailure = yield* Effect.promise(() => snapshot(failing));

        const retry = runAll(failing, undefined);
        yield* Effect.promise(() => retry.pipeline.run(retry.next));

        const reference = memory();
        const clean = runAll(reference, undefined);
        yield* Effect.promise(() => clean.pipeline.run(clean.seed));
        yield* Effect.promise(() => clean.pipeline.run(clean.next));

        expect(outcome).toBe(failure.kind === "source-throws" ? "ExtractError" : "DataError");
        expect(afterFailure).toStrictEqual(before);
        expect(yield* Effect.promise(() => snapshot(failing))).toStrictEqual(
          yield* Effect.promise(() => snapshot(reference)),
        );
      }),
    { arbitrary: { runs: 60 } },
  );
});
