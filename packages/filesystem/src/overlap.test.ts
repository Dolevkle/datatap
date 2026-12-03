import { createPipeline, defineResource, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { filesystem, stateKey } from "./filesystem.ts";
import { manifestOf, readTable } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import type { Storage } from "./storage.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-overlap-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const PIPELINE = "shop";

const signalingFirstStateRead = (
  inner: Storage,
  firstRead: PromiseWithResolvers<void>,
): Storage => ({
  read: async (key) => {
    const stored = await inner.read(key);

    if (key === stateKey(PIPELINE)) {
      firstRead.resolve();
    }

    return stored;
  },
  write: (key, body, condition) => inner.write(key, body, condition),
  upload: (key) => inner.upload(key),
  delete: (key) => inner.delete(key),
});

const heldResource = (name: string, id: number, release: Promise<void>) =>
  defineResource({
    name,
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
  const first = outcome(
    createPipeline({
      name: PIPELINE,
      destination: filesystem({
        storage: signalingFirstStateRead(storage, claimed),
        format: "jsonl",
      }),
      batchSize: 1,
    }).run(held(release.promise)),
  );

  await claimed.promise;
  const second = await outcome(
    createPipeline({ name: PIPELINE, destination: filesystem({ storage, format: "jsonl" }) }).run(
      other,
    ),
  );
  release.resolve();

  return { first: await first, second, storage };
};

describe("overlapping runs of one pipeline on the filesystem destination", () => {
  it("fails the later commit as transient when both runs load the same resource", async () => {
    const { first, second, storage } = await overlap(
      (release) => heldResource("orders", 1, release),
      defineResource({ name: "orders", load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      orders: await readTable(storage, PIPELINE, "orders", "jsonl"),
    }).toStrictEqual({
      first: `transient: filesystem failed to read state: Another run committed files of orders after this run read the state of ${PIPELINE}.`,
      second: "committed",
      orders: [{ id: 2 }],
    });
  });

  it("fails the later commit when both runs replace the same resource with one file each", async () => {
    await createPipeline({
      name: PIPELINE,
      destination: filesystem({ storage: localDirectory(directory), format: "jsonl" }),
    }).run(defineResource({ name: "plans", write: "replace", load: () => [{ id: 0 }] }));
    const { first, second, storage } = await overlap(
      (release) =>
        defineResource({
          name: "plans",
          write: "replace",
          async *load() {
            yield { id: 1 };
            await release;
          },
        }),
      defineResource({ name: "plans", write: "replace", load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      plans: await readTable(storage, PIPELINE, "plans", "jsonl"),
    }).toStrictEqual({
      first: `transient: filesystem failed to read state: Another run committed files of plans after this run read the state of ${PIPELINE}.`,
      second: "committed",
      plans: [{ id: 2 }],
    });
  });

  it("commits both runs when they load different resources", async () => {
    const { first, second, storage } = await overlap(
      (release) => heldResource("orders", 1, release),
      defineResource({ name: "customers", load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      tables: Object.keys((await manifestOf(storage, PIPELINE))?.files ?? {}).toSorted(),
      orders: await readTable(storage, PIPELINE, "orders", "jsonl"),
      customers: await readTable(storage, PIPELINE, "customers", "jsonl"),
    }).toStrictEqual({
      first: "committed",
      second: "committed",
      tables: ["customers", "orders"],
      orders: [{ id: 1 }],
      customers: [{ id: 2 }],
    });
  });
});
