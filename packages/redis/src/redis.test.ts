import { datatap, DestinationError, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { entry } from "./entry.ts";
import { InvalidKey } from "./failures.ts";
import { redis } from "./redis.ts";
import { freshPrefix, snapshot, sharedClient } from "./redis.test-utils.ts";

const customers = entry({ key: (row) => ["customer", row["id"]], ttlMs: 3_600_000 });

const orders = entry({ key: (row) => ["customer", row["customer_id"], "order", row["id"]] });

const stateOf = (stored: Awaited<ReturnType<typeof snapshot>>, table: string) =>
  stored.tables[table]?.state ?? null;

describe("redis() as the cache of a database", () => {
  const client = sharedClient();

  it.effect(
    "loads each table under the keys of its entry, replaces a table in full, and reads a row back with the same entry",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("shop");
        const cache = redis({ client, keyPrefix, entries: { customers, orders } });
        const tap = datatap({ destination: cache });
        const load = (orderIds: ReadonlyArray<number>) =>
          tap.run([
            resource("customers", {
              write: "merge",
              primaryKey: "id",
              load: () => [{ id: 42, name: "Ada", tags: ["vip"], spent: 2n ** 60n }],
            }),
            resource("orders", {
              write: "replace",
              primaryKey: "id",
              load: () => orderIds.map((id) => ({ id, customer_id: 42, total: 9.5 })),
            }),
          ]);

        await load([7, 8]);

        const second = await load([8, 9]);
        const stored = await snapshot(client, keyPrefix);
        const read = {
          key: cache.keyOf(orders, { customer_id: 42, id: 9 }),
          customer: await cache.get(customers, { id: 42 }),
          order: await cache.get(orders, { customer_id: 42, id: 9 }),
          removed: await cache.get(orders, { customer_id: 42, id: 7 }),
        };
        const customer = {
          id: 42,
          name: "Ada",
          tags: ["vip"],
          spent: "1152921504606846976",
          _datatap_load_id: second.loadId,
        };
        const order = (id: number) => ({
          id,
          customer_id: 42,
          total: 9.5,
          _datatap_load_id: second.loadId,
        });

        expect({ stored, read }).toStrictEqual({
          stored: {
            rows: {
              "customer:42": customer,
              "customer:42:order:8": order(8),
              "customer:42:order:9": order(9),
            },
            expiring: ["customer:42"],
            tables: {
              customers: {
                version: 2,
                state: stateOf(stored, "customers"),
                keys: ["customer:42"],
              },
              orders: {
                version: 2,
                state: stateOf(stored, "orders"),
                keys: ["customer:42:order:8", "customer:42:order:9"],
              },
            },
            staged: [],
          },
          read: {
            key: `${keyPrefix}:customer:42:order:9`,
            customer,
            order: order(9),
            removed: undefined,
          },
        });
      }),
  );

  it.effect(
    "fails the run as data, with the key rule as the hint, when a key part is missing",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("nokey");
        const cache = redis({ client, keyPrefix, entries: { orders } });
        const failure = await datatap({ destination: cache })
          .run(resource("orders", { primaryKey: "id", load: () => [{ id: 7 }] }))
          .then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error.cause : error),
          );
        const cause = new InvalidKey({
          message: "A key part is undefined. The parts were [customer, undefined, order, 7].",
        });

        expect({ failure, stored: await snapshot(client, keyPrefix) }).toStrictEqual({
          failure: new DestinationError({
            destination: "redis",
            operation: "insert rows",
            message: `redis failed to insert rows: ${cause.message}`,
            kind: "data",
            hint: "A key function must return at least one part, no part may be null or undefined, and the first part must not be _datatap. Build the key only from fields that every row holds.",
            cause,
          }),
          stored: { rows: {}, expiring: [], tables: {}, staged: [] },
        });
      }),
  );

  it.each([0, -1, 1.5, Number.NaN])("refuses an entry whose ttlMs is %s", (ttlMs) => {
    expect(() => redis({ client, entries: { customers: entry({ ...customers, ttlMs }) } })).toThrow(
      new RangeError(
        `The ttlMs of the entry for customers is ${ttlMs}. It must be a whole number of milliseconds above 0.`,
      ),
    );
  });
});
