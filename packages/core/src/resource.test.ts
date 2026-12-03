import { describe, expect, it } from "vite-plus/test";

import { resource } from "./resource.ts";

describe("resource", () => {
  it("normalizes the table name and defaults to append", () => {
    const issues = resource("openIssues", { load: () => [] });

    expect(issues).toMatchObject({
      table: "open_issues",
      write: "append",
      primaryKey: [],
      cursor: undefined,
    });
  });

  it("rejects a blank name", () => {
    expect(() => resource(" ", { load: () => [] })).toThrow("A resource needs a non-empty name.");
  });
});
