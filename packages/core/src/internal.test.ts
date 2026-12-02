import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import type { FailureClassification } from "./failure.ts";
import { DriverError, attempt, attemptPromise, fromEffect } from "./internal.ts";
import type { EffectConnection, EffectTransaction } from "./internal.ts";

const transient = (): FailureClassification => ({ kind: "transient" });

const transactionOver = (overrides: Partial<EffectTransaction>): EffectTransaction => ({
  lockResource: () => Effect.void,
  lockState: () => Effect.void,
  readState: () => Effect.undefined,
  applySchemaChanges: () => Effect.void,
  truncate: () => Effect.void,
  insert: () => Effect.void,
  upsert: () => Effect.void,
  writeState: () => Effect.void,
  commit: Effect.void,
  rollback: Effect.void,
  ...overrides,
});

const connectionOver = (transaction: EffectTransaction): EffectConnection => ({
  readState: (pipeline) => Effect.succeed(`state of ${pipeline}`),
  begin: Effect.succeed(transaction),
});

describe("attempt", () => {
  it.effect("returns what the function returns", () =>
    Effect.gen(function* () {
      expect(yield* attempt(() => 7)).toBe(7);
    }),
  );

  it.effect("wraps a throw as a DriverError holding the cause", () =>
    Effect.gen(function* () {
      const cause = new Error("driver crashed");
      const error = yield* Effect.flip(
        attempt(() => {
          throw cause;
        }),
      );

      expect(error).toBeInstanceOf(DriverError);
      expect(error.cause).toBe(cause);
    }),
  );

  it.effect("wraps a rejected promise as a DriverError holding the cause", () =>
    Effect.gen(function* () {
      const cause = new Error("driver rejected");
      const error = yield* Effect.flip(attemptPromise(() => Promise.reject(cause)));

      expect(error).toBeInstanceOf(DriverError);
      expect(error.cause).toBe(cause);
    }),
  );
});

describe("fromEffect", () => {
  it("rejects with the cause and closes the scope when connecting fails", async () => {
    const cause = new Error("no route to host");
    const closed: Array<string> = [];
    const destination = fromEffect(
      "driver",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed.push("connect scope");
          }),
        );

        return yield* new DriverError({ cause });
      }),
    );

    await expect(destination.connect()).rejects.toBe(cause);
    expect(destination.name).toBe("driver");
    expect(closed).toStrictEqual(["connect scope"]);
  });

  it("puts the classify function on the destination it returns", () => {
    expect(fromEffect("driver", Effect.never, transient).classify).toBe(transient);
    expect(fromEffect("driver", Effect.never).classify).toBeUndefined();
  });

  it("closes the scope when the connection closes", async () => {
    const closed: Array<string> = [];
    const connection = await fromEffect(
      "driver",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed.push("connection");
          }),
        );

        return connectionOver(transactionOver({}));
      }),
    ).connect();

    expect(closed).toStrictEqual([]);

    await connection.close();

    expect(closed).toStrictEqual(["connection"]);
  });

  it("rejects with the driver's own error when an operation fails", async () => {
    const cause = new Error("deadlock");
    const connection = await fromEffect(
      "driver",
      Effect.succeed(
        connectionOver(
          transactionOver({
            insert: () => attemptPromise(() => Promise.reject(cause)),
          }),
        ),
      ),
    ).connect();
    const transaction = await connection.begin();

    await expect(
      transaction.insert({ name: "t", writeDisposition: "append", columns: [] }, []),
    ).rejects.toBe(cause);
  });

  it("passes the arguments of each operation to the driver", async () => {
    const seen: Array<unknown> = [];
    const record =
      (operation: string) =>
      (...args: ReadonlyArray<unknown>) =>
        Effect.sync(() => {
          seen.push([operation, ...args]);
        });
    const table = { name: "t", writeDisposition: "append", columns: [] } as const;
    const connection = await fromEffect(
      "driver",
      Effect.succeed(
        connectionOver(
          transactionOver({
            lockResource: record("lockResource"),
            lockState: record("lockState"),
            applySchemaChanges: record("applySchemaChanges"),
            truncate: record("truncate"),
            insert: record("insert"),
            upsert: record("upsert"),
            writeState: record("writeState"),
            readState: (pipeline) => Effect.succeed(`inside ${pipeline}`),
          }),
        ),
      ),
    ).connect();
    const transaction = await connection.begin();
    const signal = new AbortController().signal;
    const scope = { pipeline: "p", resource: "r" };

    await transaction.lockResource(scope, signal);
    await transaction.lockState("p", signal);
    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.truncate(table);
    await transaction.insert(table, [{ id: 1 }]);
    await transaction.upsert(table, [{ id: 2 }]);
    await transaction.writeState("p", "{}");
    await transaction.commit(signal);
    await transaction.rollback();

    expect(await connection.readState("p", signal)).toBe("state of p");
    expect(await transaction.readState("p")).toBe("inside p");
    expect(seen).toStrictEqual([
      ["lockResource", scope],
      ["lockState", "p"],
      ["applySchemaChanges", [{ kind: "create-table", table }]],
      ["truncate", table],
      ["insert", table, [{ id: 1 }]],
      ["upsert", table, [{ id: 2 }]],
      ["writeState", "p", "{}"],
    ]);
  });

  it.each([
    ["lockResource", "for a lock"],
    ["lockState", "for a lock"],
    ["commit", "to commit"],
    ["readState", "to read state"],
  ] as const)("stops waiting in %s when the signal aborts", async (operation, waitingFor) => {
    const reason = new Error("run cancelled");
    const controller = new AbortController();
    const connection = await fromEffect(
      "driver",
      Effect.succeed({
        ...connectionOver(
          transactionOver({
            lockResource: () => Effect.never,
            lockState: () => Effect.never,
            commit: Effect.interruptible(Effect.never),
          }),
        ),
        readState: () => Effect.never,
      }),
    ).connect();
    const transaction = await connection.begin();
    const waiting = {
      lockResource: () =>
        transaction.lockResource({ pipeline: "p", resource: "r" }, controller.signal),
      lockState: () => transaction.lockState("p", controller.signal),
      commit: () => transaction.commit(controller.signal),
      readState: () => connection.readState("p", controller.signal),
    }[operation]();

    controller.abort(reason);

    await expect(waiting).rejects.toMatchObject({
      message: `Cancelled while waiting ${waitingFor}.`,
      cause: reason,
    });
  });

  it("finishes a commit the signal fires during unless the commit marks its wait interruptible", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const committed: Array<string> = [];
    const connection = await fromEffect(
      "driver",
      Effect.succeed(
        connectionOver(
          transactionOver({
            commit: attemptPromise(async () => {
              sent.resolve();
              await Promise.resolve();
              committed.push("COMMIT");
            }),
          }),
        ),
      ),
    ).connect();
    const transaction = await connection.begin();
    const committing = transaction.commit(controller.signal);

    await sent.promise;
    controller.abort(new Error("run cancelled"));

    await expect(committing).resolves.toBeUndefined();
    expect(committed).toStrictEqual(["COMMIT"]);
  });
});
