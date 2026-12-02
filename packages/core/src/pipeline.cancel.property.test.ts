import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type { Destination, DestinationTransaction } from "./destination.ts";
import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const Operation = Schema.Literals([
  "lockResource",
  "lockState",
  "readState",
  "applySchemaChanges",
  "insert",
  "writeState",
]);

type Operation = typeof Operation.Type;

const Settles = Schema.Literals(["resolves", "rejects"]);

type Settles = typeof Settles.Type;

const rows = defineResource({ name: "rows", load: () => [{ id: 1 }] });

const runErrorOf = (run: Promise<unknown>) =>
  Effect.promise(() =>
    run.then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).pipe(
    Effect.filterOrElse(
      (error) => error instanceof RunError,
      (error) => Effect.die(error),
    ),
  );

const slowDestination = (operation: Operation, settles: Settles) => {
  const cancel = new AbortController();
  const inner = memory();
  const calls: Array<string> = [];
  const started = Promise.withResolvers<void>();
  let inFlight = false;
  let slowed = false;

  const call = <A>(name: Operation, run: () => Promise<A>): Promise<A> => {
    calls.push(name);

    if (name !== operation || slowed) {
      return run();
    }

    slowed = true;
    inFlight = true;
    started.resolve();

    return new Promise<A>((resolve, reject) => {
      cancel.signal.addEventListener(
        "abort",
        () => {
          setTimeout(() => {
            inFlight = false;
            calls.push(`${name} ${settles}`);

            if (settles === "resolves") {
              resolve(run());
            } else {
              reject(new Error(`${name} failed`));
            }
          }, 0);
        },
        { once: true },
      );
    });
  };

  const wrap = (transaction: DestinationTransaction): DestinationTransaction => ({
    lockResource: (scope, signal) =>
      call("lockResource", () => transaction.lockResource(scope, signal)),
    lockState: (pipeline, signal) =>
      call("lockState", () => transaction.lockState(pipeline, signal)),
    readState: (pipeline) => call("readState", () => transaction.readState(pipeline)),
    applySchemaChanges: (changes) =>
      call("applySchemaChanges", () => transaction.applySchemaChanges(changes)),
    truncate: (table) => transaction.truncate(table),
    insert: (table, batch) => call("insert", () => transaction.insert(table, batch)),
    upsert: (table, batch) => transaction.upsert(table, batch),
    writeState: (pipeline, state) =>
      call("writeState", () => transaction.writeState(pipeline, state)),
    commit: (signal) => transaction.commit(signal),
    rollback: () => {
      calls.push(inFlight ? "rollback while an operation is in flight" : "rollback");

      return transaction.rollback();
    },
  });

  const destination: Destination = {
    name: "slow",
    connect: async () => {
      const connection = await inner.connect();

      return { ...connection, begin: async () => wrap(await connection.begin()) };
    },
  };

  return { destination, cancel, calls, started: started.promise, inFlight: () => inFlight };
};

const committingDestination = () => {
  const cancel = new AbortController();
  const inner = memory();
  const seen: Array<AbortSignal> = [];
  const destination: Destination = {
    name: "committing",
    connect: async () => {
      const connection = await inner.connect();

      return {
        ...connection,
        begin: async () => ({
          ...(await connection.begin()),
          commit: (signal) => {
            const stopped = new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                reject(new Error("Stopped waiting to commit."));
              });
            });

            seen.push(signal);
            cancel.abort();

            return stopped;
          },
        }),
      };
    },
  };

  return { destination, cancel, inner, seen };
};

describe("cancelling a run while a destination call is in flight", () => {
  it.effect.prop(
    "rolls back only after that call settles, whichever call it is and however it settles",
    [Operation, Settles],
    ([operation, settles]) =>
      Effect.gen(function* () {
        const slow = slowDestination(operation, settles);
        const run = createPipeline({ name: "cancelled", destination: slow.destination }).run(rows, {
          signal: slow.cancel.signal,
        });

        yield* Effect.promise(() => slow.started);
        slow.cancel.abort();

        const error = yield* runErrorOf(run);

        expect(error.kind).toBe("cancelled");
        expect(slow.inFlight()).toBe(false);
        expect(slow.calls.slice(-2)).toStrictEqual([`${operation} ${settles}`, "rollback"]);
      }),
  );

  it.effect("passes commit a signal that fires when the run is cancelled", () =>
    Effect.gen(function* () {
      const { destination, cancel, inner, seen } = committingDestination();
      const error = yield* runErrorOf(
        createPipeline({ name: "cancelled", destination }).run(rows, { signal: cancel.signal }),
      );

      expect(error.kind).toBe("cancelled");
      expect(seen.map((signal) => signal.aborted)).toStrictEqual([true]);
      expect(inner.tables()).toStrictEqual([]);
    }),
  );
});
