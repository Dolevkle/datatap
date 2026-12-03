import { describe, expect, it } from "vite-plus/test";

import type { Destination, SchemaChange } from "../destination.ts";
import { memory } from "../memory.ts";
import { datatap } from "../datatap.ts";
import { resource } from "../resource.ts";
import { RunError } from "../run-error.ts";
import type { ProgressEvent } from "./progress.ts";

const recording = (inner: Destination) => {
  const locks: Array<string> = [];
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
            claim: async (table, signal) => {
              locks.push(table);

              return transaction.claim(table, signal);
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
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "fails the resource when it sets the estimated total to %s",
    async (count) => {
      const error = await failureOf(
        datatap({ destination: memory() }).run(
          resource("rows", {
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

    await datatap({ destination: memory() }).run(
      resource("rows", {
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

  it("claims the resource's table and applies only non-empty schema changes", async () => {
    const { destination, locks, changes } = recording(memory());
    const tap = datatap({ destination });
    const events = resource("events", {
      table: "event_log",
      load: () => [{ id: 1 }],
    });

    await tap.run(events);
    await tap.run(events);

    expect(locks).toStrictEqual(["event_log", "event_log"]);
    expect(changes).toHaveLength(1);
  });

  it("neither creates a table nor reports a batch when every record is skipped", async () => {
    const { destination, changes } = recording(memory());
    const events: Array<ProgressEvent> = [];

    const result = await datatap({ destination }).run(
      resource("rows", {
        cursor: { field: "at", start: 10 },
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
