import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { localDirectory } from "./local-directory.ts";
import { describeStorage } from "./storage.test-utils.ts";

const directories: Array<string> = [];

const freshDirectory = () => {
  const directory = mkdtempSync(join(tmpdir(), "datatap-fs-"));
  directories.push(directory);

  return directory;
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describeStorage("localDirectory", async () => localDirectory(freshDirectory()));

describe("localDirectory", () => {
  it("leaves no staged files after uploads complete or abort", async () => {
    const directory = freshDirectory();
    const storage = localDirectory(directory);
    const kept = await storage.upload("t/kept.jsonl");
    const dropped = await storage.upload("t/dropped.jsonl");
    await kept.part(new Uint8Array([1]));
    await dropped.part(new Uint8Array([2]));

    await kept.complete();
    await dropped.abort();

    expect(readdirSync(join(directory, "_datatap", "tmp"))).toStrictEqual([]);
    expect(readdirSync(join(directory, "t"))).toStrictEqual(["kept.jsonl"]);
  });

  it("locates a key as its absolute path", () => {
    const directory = freshDirectory();

    expect(localDirectory(directory).locate("orders/a.parquet")).toBe(
      join(directory, "orders", "a.parquet"),
    );
  });

  it("refuses to write state while another writer holds its lock", async () => {
    const directory = freshDirectory();
    const storage = localDirectory(directory);
    const held = await storage.upload("_datatap/p.json.lock");
    await held.complete();

    await expect(
      storage.write("_datatap/p.json", new Uint8Array([1]), { ifVersion: null }),
    ).rejects.toMatchObject({ _tag: "StateLocked", kind: "transient" });
  });

  it("rejects a state lock it cannot create as that failure, not as a held lock", async () => {
    const storage = localDirectory(freshDirectory());

    await expect(
      storage.write(`_datatap/${"p".repeat(250)}.json`, new Uint8Array([1]), { ifVersion: null }),
    ).rejects.toMatchObject({ code: "ENAMETOOLONG" });
  });

  it("rejects a read it cannot perform instead of reporting a missing object", async () => {
    const directory = freshDirectory();
    mkdirSync(join(directory, "folder"));

    await expect(localDirectory(directory).read("folder")).rejects.toMatchObject({
      code: "EISDIR",
    });
  });

  it.each([
    ["EACCES", "auth"],
    ["EPERM", "auth"],
    ["EROFS", "auth"],
    ["ENOSPC", "transient"],
  ])("classifies %s as %s", (code, kind) => {
    expect(localDirectory(freshDirectory()).classify?.({ code })?.kind).toBe(kind);
  });

  it.each([null, "boom", { code: 13 }, { code: "EEXIST" }])("leaves %o unclassified", (error) => {
    expect(localDirectory(freshDirectory()).classify?.(error)).toBeUndefined();
  });
});
