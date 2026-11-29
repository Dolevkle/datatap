import { describe, expect, it } from "vite-plus/test";

import { defineResource } from "./resource.ts";
import { defineSource } from "./source.ts";

const resource = (name: string, tableName?: string) =>
  defineResource({ name, tableName: tableName ?? name, load: () => [] });

describe("defineSource", () => {
  it("groups resources under a name", () => {
    const source = defineSource({ name: "github", resources: [resource("issues")] });

    expect(source.kind).toBe("source");
    expect(source.resources.map(({ name }) => name)).toStrictEqual(["issues"]);
  });

  it("rejects duplicate resource names", () => {
    expect(() =>
      defineSource({
        name: "github",
        resources: [resource("issues"), resource("issues", "other")],
      }),
    ).toThrow('Source "github" has more than one resource named "issues".');
  });

  it("rejects two resources writing to the same table", () => {
    expect(() =>
      defineSource({ name: "github", resources: [resource("a", "items"), resource("b", "Items")] }),
    ).toThrow('Source "github" has more than one resource writing to table "items".');
  });
});

describe("defineResource", () => {
  it("normalizes the table name and defaults to append", () => {
    const issues = defineResource({ name: "openIssues", load: () => [] });

    expect(issues).toMatchObject({
      tableName: "open_issues",
      writeDisposition: "append",
      primaryKey: [],
      incremental: undefined,
    });
  });

  it("rejects a blank name", () => {
    expect(() => defineResource({ name: " ", load: () => [] })).toThrow(
      "A resource needs a non-empty name.",
    );
  });
});
