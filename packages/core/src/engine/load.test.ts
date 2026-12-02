import { describe, expect, it } from "vite-plus/test";

import type { Destination, ResourceScope, SchemaChange } from "../destination.ts";
import { memory } from "../memory.ts";
import { createPipeline } from "../pipeline.ts";
import { defineResource } from "../resource.ts";
import { RunError } from "../run-error.ts";
import type { ProgressEvent } from "./progress.ts";

const recording = (inner: Destination) => {
  const locks: Array<ResourceScope> = [];
  const changes: Array<ReadonlyArray<SchemaChange>> = [];
  const destination: Destination = {
    name: inner.name,
    connect: async () => {
      const connection = await inner.connect();

      return {
        ...connection,
        begin: async () => {
          const transaction = await connection.begin();

          return {
            ...transaction,
            lockResource: async (scope, signal) => {
              locks.push(scope);
              await transaction.lockResource(scope, signal);
            },
            applySchemaChanges: async (applied) => {
              changes.push(applied);
              await transaction.applySchemaChanges(applied);
            },
          };
        },
      };
    },
  };

  return { destination, locks, changes };
};

const failureOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

describe("loading a resource", () => {
  it("fails with a data StateError when the stored state is not datatap state", async () => {
    const destination = memory();
    const connection = await destination.connect();
    const transaction = await connection.begin();

    await transaction.writeState("broken", "not json");
    await transaction.commit();

    const error = await failureOf(
      createPipeline({ name: "broken", destination }).run(
        defineResource({ name: "rows", load: () => [{ id: 1 }] }),
      ),
    );

    expect(error.cause).toMatchObject({ _tag: "StateError", pipeline: "broken" });
    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "fails the resource when it sets the estimated total to %s",
    async (count) => {
      const error = await failureOf(
        createPipeline({ name: "estimate", destination: memory() }).run(
          defineResource({
            name: "rows",
            *load({ setEstimatedTotal }) {
              setEstimatedTotal(count);
              yield { id: 1 };
            },
          }),
        ),
      );

      expect(error.cause).toMatchObject({ _tag: "ExtractError", resource: "rows" });
    },
  );

  it("accepts an estimated total of zero", async () => {
    const events: Array<ProgressEvent> = [];

    await createPipeline({ name: "estimate", destination: memory() }).run(
      defineResource({
        name: "rows",
        *load({ setEstimatedTotal }) {
          setEstimatedTotal(0);
          yield { id: 1 };
        },
      }),
      {
        onProgress: (event) => {
          events.push(event);
        },
      },
    );

    expect(events).toContainEqual(
      expect.objectContaining({ kind: "batch-loaded", estimatedTotal: 0 }),
    );
  });

  it("locks the resource's table in the pipeline and applies only non-empty schema changes", async () => {
    const { destination, locks, changes } = recording(memory());
    const pipeline = createPipeline({ name: "locks", destination });
    const events = defineResource({
      name: "events",
      tableName: "event_log",
      load: () => [{ id: 1 }],
    });

    await pipeline.run(events);
    await pipeline.run(events);

    expect(locks).toStrictEqual([
      { pipeline: "locks", resource: "event_log" },
      { pipeline: "locks", resource: "event_log" },
    ]);
    expect(changes).toHaveLength(1);
  });

  it("neither creates a table nor reports a batch when every record is skipped", async () => {
    const { destination, changes } = recording(memory());
    const events: Array<ProgressEvent> = [];

    const result = await createPipeline({ name: "skipped", destination }).run(
      defineResource({
        name: "rows",
        incremental: { field: "at", start: 10 },
        load: () => [{ at: 1 }, { at: 2 }],
      }),
      {
        onProgress: (event) => {
          events.push(event);
        },
      },
    );

    expect(result.resources[0]).toMatchObject({ rowCount: 0, schemaChanges: [] });
    expect(changes).toStrictEqual([]);
    expect(events.map(({ kind }) => kind)).toStrictEqual(["resource-started", "resource-finished"]);
  });
});
