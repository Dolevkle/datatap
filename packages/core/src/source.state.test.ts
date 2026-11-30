import { describe, expect, it } from "vite-plus/test";

import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { defineSource } from "./source.ts";

describe("two sources in one pipeline", () => {
  it("does not give one source's resource the cursor of another source's resource with the same name", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "trackers", destination });
    const github = defineSource({
      name: "github",
      resources: [
        defineResource({
          name: "issues",
          tableName: "github_issues",
          incremental: { field: "updated_at" },
          load: () => [{ id: 1, updated_at: "2026-06-01T00:00:00Z" }],
        }),
      ],
    });
    const gitlab = defineSource({
      name: "gitlab",
      resources: [
        defineResource({
          name: "issues",
          tableName: "gitlab_issues",
          incremental: { field: "updated_at" },
          load: () => [{ id: 7, updated_at: "2026-01-01T00:00:00Z" }],
        }),
      ],
    });

    await pipeline.run(github);
    const result = await pipeline.run(gitlab);

    expect(result.resources[0]?.rowCount).toBe(1);
  });
});

const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index + 1 }));

describe("resources whose name is another resource's table", () => {
  it("does not give a resource the cursor stored for the table named like it", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "crm", destination });
    const users = defineResource({
      name: "users",
      tableName: "accounts",
      incremental: { field: "id" },
      load: () => ids(5),
    });
    const accounts = defineResource({
      name: "accounts",
      tableName: "people",
      incremental: { field: "id" },
      load: () => ids(105),
    });

    await pipeline.run(users);
    const result = await pipeline.run(accounts);

    expect(result.resources[0]?.rowCount).toBe(105);
  });
});
