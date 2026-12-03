import { describe, expect, it } from "vite-plus/test";

import { filesystem, localDirectory } from "./filesystem.ts";
import { s3 } from "./filesystem/s3.ts";
import { createPipeline, defineResource, memory } from "./index.ts";
import { postgres } from "./postgres.ts";
import { restApi } from "./rest.ts";
import { sqlite } from "./sqlite.ts";

describe("datatap", () => {
  it("runs a pipeline using only the umbrella package", async () => {
    const destination = memory();

    const result = await createPipeline({ name: "umbrella", destination }).run(
      defineResource({ name: "rows", load: () => [{ id: 1 }] }),
    );

    expect(result.resources[0]?.rowCount).toBe(1);
  });

  it("exposes every source and destination from its subpath", () => {
    expect(
      restApi({ name: "api", client: { baseUrl: "https://api.example.com" }, resources: ["items"] })
        .kind,
    ).toBe("source");
    expect(sqlite({ path: ":memory:" }).name).toBe("sqlite");
    expect(postgres({ connectionString: "postgres://localhost/db" }).name).toBe("postgres");
    expect(filesystem({ storage: localDirectory("lake"), format: "jsonl" }).name).toBe(
      "filesystem",
    );
    expect(filesystem({ storage: s3({ bucket: "lake" }), format: "parquet" }).name).toBe(
      "filesystem",
    );
  });
});
