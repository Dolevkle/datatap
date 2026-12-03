import { describe, expect, it } from "vite-plus/test";

import { datatap } from "./datatap.ts";
import { memory } from "./memory.ts";
import { resource } from "./resource.ts";

describe("two resources with the same name", () => {
  it("keep their own cursors when they write different tables", async () => {
    const tap = datatap({ destination: memory() });
    const github = resource("issues", {
      table: "github_issues",
      cursor: { field: "updated_at" },
      load: () => [{ id: 1, updated_at: "2026-06-01T00:00:00Z" }],
    });
    const gitlab = resource("issues", {
      table: "gitlab_issues",
      cursor: { field: "updated_at" },
      load: () => [{ id: 7, updated_at: "2026-01-01T00:00:00Z" }],
    });

    await tap.run(github);
    const result = await tap.run(gitlab);

    expect(result.resources[0]?.rowCount).toBe(1);
  });
});

const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index + 1 }));

describe("resources whose name is another resource's table", () => {
  it("does not give a resource the cursor stored for the table named like it", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const users = resource("users", {
      table: "accounts",
      cursor: { field: "id" },
      load: () => ids(5),
    });
    const accounts = resource("accounts", {
      table: "people",
      cursor: { field: "id" },
      load: () => ids(105),
    });

    await tap.run(users);
    const result = await tap.run(accounts);

    expect(result.resources[0]?.rowCount).toBe(105);
  });
});
