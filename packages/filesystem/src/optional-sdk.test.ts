import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const FIXTURE = fileURLToPath(new URL("without-aws-sdk.fixture.ts", import.meta.url));

describe("the filesystem package without @aws-sdk/client-s3", () => {
  const directory = mkdtempSync(join(tmpdir(), "datatap-without-sdk-"));
  const output = Promise.withResolvers<string>();

  beforeAll(async () => {
    output.resolve((await promisify(execFile)(process.execPath, [FIXTURE, directory])).stdout);
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("loads into a local directory and fails only when s3 is imported", async () => {
    expect((await output.promise).trim()).toBe(
      JSON.stringify({
        rows: [{ resource: "rows", rowCount: 1 }],
        s3Import: "Error: Cannot find package '@aws-sdk/client-s3'",
      }),
    );
  });
});
