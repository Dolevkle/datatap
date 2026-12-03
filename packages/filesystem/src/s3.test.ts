import { ListMultipartUploadsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createPipeline, defineResource } from "@datatap/core";
import { describe, expect, inject, it } from "vite-plus/test";

import { filesystem } from "./filesystem.ts";
import { readTable } from "./filesystem.test-utils.ts";
import { PART_SIZE, s3 } from "./s3.ts";
import { freshBucket, testClient } from "./s3.test-utils.ts";
import { describeStorage } from "./storage.test-utils.ts";

const client = testClient(inject("s3Endpoint"));

describeStorage("s3", async () =>
  s3({ bucket: await freshBucket(client), prefix: "lake/raw", client }),
);

describe("filesystem destination on s3", () => {
  it("loads a pipeline into Parquet files under the prefix", async () => {
    const storage = s3({ bucket: await freshBucket(client), prefix: "/lake/", client });
    const issues = defineResource({ name: "issues", load: () => [{ id: 1, title: "Crash" }] });

    await createPipeline({
      name: "github",
      destination: filesystem({ storage, format: "parquet" }),
    }).run(issues);

    expect(await readTable(storage, "github", "issues", "parquet")).toStrictEqual([
      { id: 1, title: "Crash" },
    ]);
  });

  it("fails with a data error when the bucket does not exist", async () => {
    const storage = s3({ bucket: `missing-${crypto.randomUUID()}`, client });
    const rows = defineResource({ name: "rows", load: () => [{ id: 1 }] });

    await expect(
      createPipeline({
        name: "missing",
        destination: filesystem({ storage, format: "jsonl" }),
      }).run(rows),
    ).rejects.toMatchObject({ cause: { _tag: "DestinationError", kind: "data" } });
  });
});

const keysIn = async (bucket: string) =>
  (await client.send(new ListObjectsV2Command({ Bucket: bucket }))).Contents?.map(
    (object) => object.Key,
  );

const uploadsIn = async (bucket: string) =>
  (await client.send(new ListMultipartUploadsCommand({ Bucket: bucket }))).Uploads?.length ?? 0;

describe("s3 storage", () => {
  it.each([
    ["//lake/raw//", ["lake/raw/t/a.jsonl"]],
    [undefined, ["t/a.jsonl"]],
  ])("stores keys under the prefix %s", async (prefix, keys) => {
    const bucket = await freshBucket(client);
    const upload = await s3({ bucket, prefix, client }).upload("t/a.jsonl");
    await upload.part(new Uint8Array([1]));

    await upload.complete();

    expect(await keysIn(bucket)).toStrictEqual(keys);
  });

  it("starts a multipart upload once a part is full and aborts it", async () => {
    const bucket = await freshBucket(client);
    const upload = await s3({ bucket, client }).upload("t/big.parquet");
    await upload.part(new Uint8Array(PART_SIZE));
    const started = await uploadsIn(bucket);

    await upload.abort();

    expect([started, await uploadsIn(bucket), await keysIn(bucket)]).toStrictEqual([
      1,
      0,
      undefined,
    ]);
  });

  it("reports a missing bucket on read and write instead of a missing object", async () => {
    const storage = s3({ bucket: `missing-${crypto.randomUUID()}`, client });

    await expect(storage.read("state.json")).rejects.toMatchObject({ name: "NoSuchBucket" });
    await expect(
      storage.write("state.json", new Uint8Array([1]), { ifVersion: null }),
    ).rejects.toMatchObject({ name: "NoSuchBucket" });
  });
});
