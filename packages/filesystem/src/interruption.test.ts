import { ListMultipartUploadsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createPipeline, defineResource } from "@datatap/core";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { filesystem } from "./filesystem.ts";
import { manifestOf, readTable } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import { s3 } from "./s3.ts";
import { freshBucket, testClient } from "./s3.test-utils.ts";
import type { Storage } from "./storage.ts";

const FIXTURE = fileURLToPath(new URL("interrupted-run.fixture.ts", import.meta.url));

const PIPELINE = "interrupted";

const client = testClient(inject("s3Endpoint"));

const directories: Array<string> = [];

afterAll(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface Target {
  readonly args: ReadonlyArray<string>;
  readonly storage: Storage;
  readonly dataKeys: () => Promise<ReadonlyArray<string>>;
  readonly openUploads: () => Promise<number>;
}

const filesUnder = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(root.length + 1)
        .replaceAll("\\", "/"),
    );

const localTarget = (): Target => {
  const directory = mkdtempSync(join(tmpdir(), "datatap-interrupted-"));
  directories.push(directory);

  return {
    args: ["local", directory],
    storage: localDirectory(directory),
    dataKeys: async () => filesUnder(directory),
    openUploads: async () => readdirSync(join(directory, "_datatap", "tmp")).length,
  };
};

const s3Target = async (): Promise<Target> => {
  const bucket = await freshBucket(client);

  return {
    args: ["s3", inject("s3Endpoint"), bucket],
    storage: s3({ bucket, prefix: "lake", client }),
    dataKeys: async () => {
      const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket }));

      return (listed.Contents ?? []).flatMap(({ Key }) =>
        Key === undefined ? [] : [Key.replace(/^lake\//, "")],
      );
    },
    openUploads: async () => {
      const listed = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket }));

      return listed.Uploads?.length ?? 0;
    },
  };
};

const TARGETS: ReadonlyArray<readonly [string, () => Promise<Target>]> = [
  ["a local directory", async () => localTarget()],
  ["s3", s3Target],
];

const runOnce = (storage: Storage, ids: ReadonlyArray<number>) =>
  createPipeline({ name: PIPELINE, destination: filesystem({ storage, format: "jsonl" }) }).run(
    defineResource({ name: "rows", load: () => ids.map((id) => ({ id, payload: "small" })) }),
  );

const midResourceChild = async (args: ReadonlyArray<string>) => {
  const child = spawn(process.execPath, [FIXTURE, ...args], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines: Array<string> = [];
  const midResource = Promise.withResolvers<void>();

  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);

    if (line === "mid-resource") {
      midResource.resolve();
    }
  });

  await Promise.race([
    midResource.promise,
    exited.then(() => {
      throw new Error(
        `The run ended before it reached the middle of the resource: ${lines.join("\n")}`,
      );
    }),
  ]);

  return { child, exited, lines };
};

const interruptedRun = async (targetOf: () => Promise<Target>) => {
  const target = await targetOf();
  await runOnce(target.storage, [0]);
  const committed = await manifestOf(target.storage, PIPELINE);

  return { target, committed, ...(await midResourceChild(target.args)) };
};

type InterruptedRun = Awaited<ReturnType<typeof interruptedRun>>;

const startedMidResource = (targetOf: () => Promise<Target>) => {
  const started = Promise.withResolvers<InterruptedRun>();

  beforeAll(async () => {
    started.resolve(await interruptedRun(targetOf));
  });

  afterAll(async () => {
    (await started.promise).child.kill("SIGKILL");
  });

  return started.promise;
};

const strayKeys = async (target: Target) => {
  const listed = new Set(
    Object.values((await manifestOf(target.storage, PIPELINE))?.files ?? {}).flat(),
  );

  return (await target.dataKeys()).filter(
    (key) => !key.startsWith("_datatap/") && !listed.has(key),
  );
};

describe.each(TARGETS)("a run into %s killed mid-resource", (_name, targetOf) => {
  const started = startedMidResource(targetOf);

  it("keeps the committed state after SIGKILL and leaves only the open upload behind", async () => {
    const { target, committed, child, exited } = await started;

    child.kill("SIGKILL");

    expect({
      exit: await exited,
      manifest: await manifestOf(target.storage, PIPELINE),
      strays: await strayKeys(target),
      openUploads: await target.openUploads(),
    }).toStrictEqual({ exit: [null, "SIGKILL"], manifest: committed, strays: [], openUploads: 1 });

    await runOnce(target.storage, [1]);

    expect(await readTable(target.storage, PIPELINE, "rows", "jsonl")).toStrictEqual([
      { id: 0, payload: "small" },
      { id: 1, payload: "small" },
    ]);
  });
});

describe.each(TARGETS)("a run into %s stopped mid-resource by SIGTERM", (_name, targetOf) => {
  const started = startedMidResource(targetOf);

  it("cancels, commits nothing, removes its upload and exits on its own", async () => {
    const { target, committed, child, exited, lines } = await started;

    child.kill("SIGTERM");

    expect({
      exit: await exited,
      outcome: lines.at(-1),
      manifest: await manifestOf(target.storage, PIPELINE),
      strays: await strayKeys(target),
      openUploads: await target.openUploads(),
    }).toStrictEqual({
      exit: [0, null],
      outcome: JSON.stringify({
        kind: "cancelled",
        resources: [{ resource: "rows", status: "failed" }],
      }),
      manifest: committed,
      strays: [],
      openUploads: 0,
    });
  });
});
