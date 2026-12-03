import { createPipeline, defineResource, RunError } from "@datatap/core";

import { filesystem } from "./filesystem.ts";
import { localDirectory } from "./local-directory.ts";
import { PART_SIZE, s3 } from "./s3.ts";
import { testClient } from "./s3.test-utils.ts";
import type { Storage } from "./storage.ts";

const [kind = "", location = "", bucket = ""] = process.argv.slice(2);

const client = kind === "s3" ? testClient(location) : undefined;

const target =
  client === undefined ? localDirectory(location) : s3({ bucket, prefix: "lake", client });

const progress = { partSizeWritten: false };

const observed = (inner: Storage): Storage => ({
  read: (key) => inner.read(key),
  write: (key, body, condition) => inner.write(key, body, condition),
  delete: (key) => inner.delete(key),
  upload: async (key) => {
    const upload = await inner.upload(key);
    let written = 0;

    return {
      part: async (bytes) => {
        await upload.part(bytes);
        written += bytes.length;

        if (written >= PART_SIZE) {
          progress.partSizeWritten = true;
        }
      },
      complete: () => upload.complete(),
      abort: () => upload.abort(),
    };
  },
});

const PAYLOAD = "x".repeat(1024);

const printLine = (line: string) => process.stdout.write(`${line}\n`);

const rows = defineResource({
  name: "rows",
  async *load({ signal }) {
    for (let id = 1; !progress.partSizeWritten; id += 1) {
      yield { id, payload: PAYLOAD };
    }

    printLine("mid-resource");
    await new Promise((resolve) => {
      signal.addEventListener("abort", resolve, { once: true });
    });
  },
});

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
process.stdin.resume();

try {
  await createPipeline({
    name: "interrupted",
    destination: filesystem({ storage: observed(target), format: "jsonl" }),
    batchSize: 1000,
  }).run(rows, { signal: controller.signal });
  printLine(JSON.stringify({ outcome: "completed" }));
} catch (error) {
  if (!(error instanceof RunError)) {
    throw error;
  }

  printLine(
    JSON.stringify({
      kind: error.kind,
      resources: error.resources.map(({ resource, status }) => ({ resource, status })),
    }),
  );
} finally {
  client?.destroy();
  process.stdin.destroy();
}
