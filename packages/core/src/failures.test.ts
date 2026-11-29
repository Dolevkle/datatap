import { describe, expect, it } from "vite-plus/test";

import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";

describe("failed runs", () => {
  it("rolls back rows and state when a resource throws midway", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "flaky", destination, batchSize: 1 });
    let fail = true;
    const events = defineResource({
      name: "events",
      incremental: { cursor: "at" },
      async *load() {
        yield { at: 1 };
        yield { at: 2 };

        if (fail) {
          throw new Error("API returned 500");
        }
      },
    });

    await expect(pipeline.run(events)).rejects.toMatchObject({
      _tag: "ExtractError",
      resource: "events",
      message: 'Resource "events" failed: API returned 500',
    });
    expect(destination.tables()).toStrictEqual([]);

    fail = false;
    const retry = await pipeline.run(events);

    expect(retry.resources[0]?.rowCount).toBe(2);
  });

  it("keeps resources that finished before a later one failed", async () => {
    const destination = memory();
    const good = defineResource({ name: "good", load: () => [{ id: 1 }] });
    const bad = defineResource({
      name: "bad",
      load: () => {
        throw new Error("misconfigured");
      },
    });

    await expect(
      createPipeline({ name: "partial", destination }).run([good, bad]),
    ).rejects.toMatchObject({ _tag: "ExtractError", resource: "bad" });
    expect(destination.tables().map(({ name }) => name)).toStrictEqual(["good"]);
  });

  it("rejects yielded values that are not records", async () => {
    const pipeline = createPipeline({ name: "invalid", destination: memory() });
    const numbers = defineResource({ name: "numbers", load: () => [[1, 2]] });

    await expect(pipeline.run(numbers)).rejects.toMatchObject({
      _tag: "DataError",
      message: 'Resource "numbers" yielded number where a record object was expected.',
    });
  });

  it("reports destination failures with the failing operation", async () => {
    const destination = memory();
    const connection = await destination.connect();
    const blocking = await connection.begin();
    const pipeline = createPipeline({ name: "busy", destination });

    await expect(
      pipeline.run(defineResource({ name: "rows", load: () => [{ id: 1 }] })),
    ).rejects.toMatchObject({ _tag: "DestinationError", operation: "begin a transaction" });
    await blocking.rollback();
  });

  it("rejects stored state it cannot decode", async () => {
    const destination = memory();
    const connection = await destination.connect();
    const transaction = await connection.begin();

    await transaction.writeState("corrupt", '{"version":2}');
    await transaction.commit();

    await expect(
      createPipeline({ name: "corrupt", destination }).run(
        defineResource({ name: "rows", load: () => [] }),
      ),
    ).rejects.toMatchObject({ _tag: "StateError", pipeline: "corrupt" });
  });

  it("aborts the resource when the run's signal is aborted", async () => {
    const controller = new AbortController();
    const { promise: waiting, resolve: markWaiting } = Promise.withResolvers<AbortSignal>();
    const stream = defineResource({
      name: "stream",
      async *load({ signal }) {
        yield { id: 1 };
        markWaiting(signal);
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
      },
    });
    const run = createPipeline({ name: "abort", destination: memory() }).run(stream, {
      signal: controller.signal,
    });
    const resourceSignal = await waiting;

    controller.abort();

    await expect(run).rejects.toBeDefined();
    expect(resourceSignal.aborted).toBe(true);
  });
});

describe("definition errors", () => {
  it("rejects a blank pipeline name and an invalid batch size", () => {
    expect(() => createPipeline({ name: "", destination: memory() })).toThrow(
      "A pipeline needs a non-empty name.",
    );
    expect(() => createPipeline({ name: "p", destination: memory(), batchSize: 0 })).toThrow(
      "batchSize must be a positive integer, got 0.",
    );
  });
});
