import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { position } from "./position.ts";
import type { Position } from "./position.ts";
import { resource } from "./resource.ts";
import type { RowOf } from "./resource.ts";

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

  it("keeps the row type of a source that also yields positions", () => {
    expectTypeOf<RowOf<AsyncGenerator<Position | { readonly id: number }>>>().toEqualTypeOf<{
      readonly id: number;
    }>();
    expectTypeOf<
      RowOf<Iterable<Position | ReadonlyArray<{ readonly id: number }>>>
    >().toEqualTypeOf<{
      readonly id: number;
    }>();

    const issues = resource("issues", {
      primaryKey: "id",
      cursor: { field: "id" },
      async *load() {
        yield { id: 1 };
        yield position("1");
      },
    });

    expect(issues.cursor).toStrictEqual({ field: "id", start: undefined });
  });
});
