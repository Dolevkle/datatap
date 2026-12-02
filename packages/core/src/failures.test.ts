import { describe, expect, it } from "vite-plus/test";

import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

describe("failed runs", () => {
  it("rolls back rows and state when a resource throws midway", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "flaky", destination, batchSize: 1 });
    let fail = true;
    const events = defineResource({
      name: "events",
      incremental: { field: "at" },
      async *load() {
        yield { at: 1 };
        yield { at: 2 };

        if (fail) {
          throw new Error("API returned 500");
        }
      },
    });

    const error = await runErrorOf(pipeline.run(events));

    expect(error.message).toBe('Resource "events" failed: API returned 500');
    expect(error.cause).toMatchObject({ _tag: "ExtractError", resource: "events" });
    expect([error.kind, error.retryable, error.hint]).toStrictEqual(["unknown", false, undefined]);
    expect(destination.tables()).toStrictEqual([]);

    fail = false;
    const retry = await pipeline.run(events);

    expect(retry.resources[0]?.rowCount).toBe(2);
  });

  it("reports what loaded, failed and was skipped when a later resource fails", async () => {
    const destination = memory();
    const events: Array<unknown> = [];
    const good = defineResource({ name: "good", load: () => [{ id: 1 }] });
    const bad = defineResource({
      name: "bad",
      load: () => {
        throw new Error("misconfigured");
      },
    });
    const later = defineResource({ name: "later", load: () => [{ id: 2 }] });

    const error = await runErrorOf(
      createPipeline({ name: "partial", destination }).run([good, bad, later], {
        onProgress: (event) => {
          events.push(event);
        },
      }),
    );

    expect(error.pipeline).toBe("partial");
    expect(error.resources).toStrictEqual([
      {
        status: "loaded",
        resource: "good",
        table: "good",
        rowCount: 1,
        schemaChanges: [{ kind: "create-table", table: destination.tables()[0] }],
      },
      { status: "failed", resource: "bad", table: "bad" },
      { status: "skipped", resource: "later", table: "later" },
    ]);
    expect(destination.rows("good")).toStrictEqual([{ id: 1, _datatap_load_id: error.loadId }]);
    expect(destination.tables().map(({ name }) => name)).toStrictEqual(["good"]);
    expect(events.at(-1)).toStrictEqual({
      kind: "resource-failed",
      resource: "bad",
      error: error.cause,
    });
  });

  it("marks only the position that failed when a resource is listed twice", async () => {
    const flaky = defineResource({
      name: "flaky",
      load: () => {
        throw new Error("down");
      },
    });
    const other = defineResource({ name: "other", load: () => [{ id: 1 }] });

    const error = await runErrorOf(
      createPipeline({ name: "twice", destination: memory() }).run([flaky, other, flaky]),
    );

    expect(error.resources.map(({ status }) => status)).toStrictEqual([
      "failed",
      "skipped",
      "skipped",
    ]);
  });

  it("classifies errors a load function throws with a kind and a hint", async () => {
    const expired = Object.assign(new Error("token expired"), {
      kind: "auth",
      hint: "Refresh the token.",
    });
    const resource = defineResource({
      name: "private",
      load: () => {
        throw expired;
      },
    });

    const error = await runErrorOf(
      createPipeline({ name: "classified", destination: memory() }).run(resource),
    );

    expect([error.kind, error.retryable, error.hint]).toStrictEqual([
      "auth",
      false,
      "Refresh the token.",
    ]);
  });

  it("rejects yielded values that are not records", async () => {
    const pipeline = createPipeline({ name: "invalid", destination: memory() });
    const numbers = defineResource({ name: "numbers", load: () => [[1, 2]] });

    const error = await runErrorOf(pipeline.run(numbers));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message: 'Resource "numbers" yielded number where a record object was expected.',
    });
    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
  });

  it("reports destination failures with the failing operation", async () => {
    const destination = memory();
    const connection = await destination.connect();
    const blocking = await connection.begin();
    const pipeline = createPipeline({ name: "busy", destination });

    const error = await runErrorOf(
      pipeline.run(defineResource({ name: "rows", load: () => [{ id: 1 }] })),
    );

    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      operation: "begin a transaction",
    });
    expect(error.resources).toStrictEqual([{ status: "failed", resource: "rows", table: "rows" }]);
    expect([error.kind, error.retryable]).toStrictEqual(["unknown", false]);
    await blocking.rollback();
  });

  it("rejects stored state it cannot decode", async () => {
    const destination = memory();
    const connection = await destination.connect();
    const transaction = await connection.begin();

    await transaction.writeState("corrupt", '{"version":2}');
    await transaction.commit(new AbortController().signal);

    const error = await runErrorOf(
      createPipeline({ name: "corrupt", destination }).run(
        defineResource({ name: "rows", load: () => [] }),
      ),
    );

    expect(error.cause).toMatchObject({ _tag: "StateError", pipeline: "corrupt" });
    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
    expect(error.resources).toStrictEqual([{ status: "skipped", resource: "rows", table: "rows" }]);
  });

  it("skips every resource when the destination cannot connect", async () => {
    const cause = new Error("connection refused");
    const error = await runErrorOf(
      createPipeline({
        name: "offline",
        destination: { name: "offline", connect: () => Promise.reject(cause) },
      }).run(defineResource({ name: "rows", load: () => [{ id: 1 }] })),
    );

    expect(error.cause).toMatchObject({ _tag: "DestinationError", operation: "connect" });
    expect(error.resources).toStrictEqual([{ status: "skipped", resource: "rows", table: "rows" }]);
  });

  it.each([
    ["a kind and a hint", { kind: "rate-limit", hint: "Wait" }, "rate-limit", true, "Wait"],
    ["an unknown kind", { kind: "bogus", hint: "Wait" }, "unknown", false, "Wait"],
    ["a hint without a kind", { hint: "Wait" }, "unknown", false, "Wait"],
    ["a kind without a hint", { kind: "auth" }, "auth", false, undefined],
    ["a hint that is not text", { kind: "auth", hint: 5 }, "auth", false, undefined],
  ])("classifies a thrown object with %s", async (_what, thrown, kind, retryable, hint) => {
    const error = await runErrorOf(
      createPipeline({ name: "classify", destination: memory() }).run(
        defineResource({
          name: "rows",
          load: () => {
            throw thrown;
          },
        }),
      ),
    );

    expect([error.kind, error.retryable, error.hint]).toStrictEqual([kind, retryable, hint]);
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

describe("cancelled runs", () => {
  it("rejects with a RunError that keeps what loaded when the signal aborts mid-resource", async () => {
    const controller = new AbortController();
    const destination = memory();
    const loaded = defineResource({ name: "loaded", load: () => [{ id: 1 }] });
    const slow = defineResource({
      name: "slow",
      async *load({ signal }) {
        yield { id: 2 };
        controller.abort();
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
      },
    });
    const later = defineResource({ name: "later", load: () => [{ id: 3 }] });

    const error = await runErrorOf(
      createPipeline({ name: "cancel", destination, batchSize: 1 }).run([loaded, slow, later], {
        signal: controller.signal,
      }),
    );

    expect(error.resources.map(({ status }) => status)).toStrictEqual([
      "loaded",
      "failed",
      "skipped",
    ]);
    expect(destination.rows("loaded")).toStrictEqual([{ id: 1, _datatap_load_id: error.loadId }]);
    expect(destination.tables().map(({ name }) => name)).toStrictEqual(["loaded"]);
    expect([error.kind, error.retryable]).toStrictEqual(["cancelled", true]);
  });

  it("rejects with every resource skipped when the signal is already aborted", async () => {
    const controller = new AbortController();

    controller.abort();

    const error = await runErrorOf(
      createPipeline({ name: "cancel", destination: memory() }).run(
        defineResource({ name: "rows", load: () => [{ id: 1 }] }),
        { signal: controller.signal },
      ),
    );

    expect(error.resources).toStrictEqual([{ status: "skipped", resource: "rows", table: "rows" }]);
    expect(error.kind).toBe("cancelled");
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
