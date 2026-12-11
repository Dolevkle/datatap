import { describe, expect, it } from "vite-plus/test";

import type { Destination } from "./destination.ts";
import { datatap } from "./datatap.ts";
import { memory } from "./memory.ts";
import { resource } from "./resource.ts";
import type { Resource } from "./resource.ts";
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

const withoutDelete = (inner: Destination): Destination => ({
  name: "append-only-store",
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const { delete: _unsupported, ...transaction } = await connection.begin();

        return transaction;
      },
    };
  },
});

const failingDelete = (inner: Destination): Destination => ({
  name: "broken-store",
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => ({
        ...(await connection.begin()),
        delete: async () => {
          throw new Error("delete refused");
        },
      }),
    };
  },
});

interface Order {
  readonly id: number;
  readonly gone: boolean;
}

describe("a resource with a deleted function", () => {
  it("fails before pulling a record or writing when the destination cannot delete", async () => {
    const inner = memory();
    let pulled = false;
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => order.gone,
      async *load() {
        pulled = true;
        yield { id: 1, gone: false };
      },
    });

    const error = await runErrorOf(datatap({ destination: withoutDelete(inner) }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      resource: "orders",
      message:
        'Resource "orders" marks records as deleted, but destination "append-only-store" does not support deletes.',
    });
    expect([error.kind, error.retryable, pulled, inner.tables()]).toStrictEqual([
      "data",
      false,
      false,
      [],
    ]);
  });

  it("names the destination operation when a delete fails", async () => {
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => order.gone,
      load: () => [{ id: 1, gone: true }],
    });

    const error = await runErrorOf(datatap({ destination: failingDelete(memory()) }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      destination: "broken-store",
      operation: "delete rows",
      message: "broken-store failed to delete rows: delete refused",
    });
  });

  it("fails the resource as data when the function throws, keeping earlier rows out of the table", async () => {
    const destination = memory();
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => {
        if (order.id === 2) {
          throw new Error("no gone flag");
        }

        return order.gone;
      },
      load: () => [
        { id: 1, gone: false },
        { id: 2, gone: false },
      ],
    });

    const error = await runErrorOf(datatap({ destination }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      resource: "orders",
      message: 'The deleted function of resource "orders" failed: no gone flag',
    });
    expect(destination.tables()).toStrictEqual([]);
  });

  it("fails the resource as data when the function does not return a boolean", async () => {
    const orders = Object.assign(
      resource("orders", {
        write: "merge",
        primaryKey: "id",
        deleted: (order: Order) => order.gone,
        load: () => [{ id: 1, gone: false }],
      }),
      { deleted: () => undefined },
    );

    const error = await runErrorOf(datatap({ destination: memory() }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message:
        'The deleted function of resource "orders" failed: it returned undefined, not a boolean',
    });
  });

  it("keeps a row's key when a later record deletes it and an even later one brings it back", async () => {
    const destination = memory();
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => order.gone,
      load: () => [
        { id: 1, gone: false },
        { id: 1, gone: true },
        { id: 1, gone: false },
      ],
    });

    await datatap({ destination }).run(orders);

    expect(destination.rows("orders")).toMatchObject([{ id: 1, gone: false }]);
  });
});

interface LooseOptions {
  readonly write?: string | undefined;
  readonly deleted?: unknown;
  readonly load?: unknown;
}

interface UntypedResources {
  make(name: string, options: LooseOptions): Resource;
}

const untyped: UntypedResources = { make: resource };

describe("resource", () => {
  it.each(["append", "replace", undefined] as const)("rejects deleted with write: %s", (write) => {
    expect(() => untyped.make("orders", { write, deleted: () => false, load: () => [] })).toThrow(
      `Resource "orders" sets deleted, which needs write: "merge", not "${write ?? "append"}".`,
    );
  });
});
