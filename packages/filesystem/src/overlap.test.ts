import { datatap, resource, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { filesystem, stateKey } from "./filesystem.ts";
import { readTable } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import type { Storage } from "./storage.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-overlap-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const signalingClaim = (
  inner: Storage,
  table: string,
  claimed: PromiseWithResolvers<void>,
): Storage => {
  let reads = 0;

  return {
    read: async (key) => {
      const stored = await inner.read(key);

      if (key === stateKey(table)) {
        reads += 1;
      }

      if (reads === 2) {
        claimed.resolve();
      }

      return stored;
    },
    write: (key, body, condition) => inner.write(key, body, condition),
    upload: (key) => inner.upload(key),
    delete: (key) => inner.delete(key),
  };
};

const heldResource = (name: string, id: number, release: Promise<void>) =>
  resource(name, {
    async *load() {
      yield { id };
      await release;
    },
  });

const outcome = (run: Promise<unknown>) =>
  run.then(
    () => "committed",
    (error: unknown) =>
      error instanceof RunError ? `${error.kind}: ${error.message}` : String(error),
  );

const overlap = async (held: (release: Promise<void>) => Resource, other: Resource) => {
  const claimed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const storage = localDirectory(directory);
  const target = held(release.promise);
  const first = outcome(
    datatap({
      destination: filesystem({
        storage: signalingClaim(storage, target.table, claimed),
        format: "jsonl",
      }),
      batchSize: 1,
    }).run(target),
  );

  await claimed.promise;
  const second = await outcome(
    datatap({ destination: filesystem({ storage, format: "jsonl" }) }).run(other),
  );
  release.resolve();

  return { first: await first, second, storage };
};

describe("overlapping runs on the filesystem destination", () => {
  it("fails the later commit as transient when both runs load the same table", async () => {
    const { first, second, storage } = await overlap(
      (release) => heldResource("orders", 1, release),
      resource("orders", { load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      orders: await readTable(storage, "orders", "jsonl"),
    }).toStrictEqual({
      first:
        "transient: filesystem failed to commit: The state object _datatap/orders.json changed since this run read it.",
      second: "committed",
      orders: [{ id: 2 }],
    });
  });

  it("fails the later commit when both runs replace the same table with one file each", async () => {
    await datatap({
      destination: filesystem({ storage: localDirectory(directory), format: "jsonl" }),
    }).run(resource("plans", { write: "replace", load: () => [{ id: 0 }] }));
    const { first, second, storage } = await overlap(
      (release) =>
        resource("plans", {
          write: "replace",
          async *load() {
            yield { id: 1 };
            await release;
          },
        }),
      resource("plans", { write: "replace", load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      plans: await readTable(storage, "plans", "jsonl"),
    }).toStrictEqual({
      first:
        "transient: filesystem failed to commit: The state object _datatap/plans.json changed since this run read it.",
      second: "committed",
      plans: [{ id: 2 }],
    });
  });

  it("commits both runs when they load different tables", async () => {
    const { first, second, storage } = await overlap(
      (release) => heldResource("orders", 1, release),
      resource("customers", { load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      states: readdirSync(join(directory, "_datatap"))
        .filter((name) => name.endsWith(".json"))
        .toSorted(),
      orders: await readTable(storage, "orders", "jsonl"),
      customers: await readTable(storage, "customers", "jsonl"),
    }).toStrictEqual({
      first: "committed",
      second: "committed",
      states: ["customers.json", "orders.json"],
      orders: [{ id: 1 }],
      customers: [{ id: 2 }],
    });
  });
});
