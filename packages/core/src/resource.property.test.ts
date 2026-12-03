import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { resource } from "./resource.ts";

const Options = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  primaryKey: Schema.Array(Schema.Literals(["id", "region"])).check(Schema.isMaxLength(2)),
});

const load = () => [{ id: 1, region: "eu" }];

const outcomeOf = (build: () => void) => {
  try {
    build();

    return "accepted";
  } catch (error) {
    return error instanceof TypeError ? "TypeError" : String(error);
  }
};

describe("resource()", () => {
  it.prop(
    "throws a TypeError for write: merge with no key columns, and accepts every other write and key",
    [Options],
    ([{ write, primaryKey }]) => {
      const outcome = outcomeOf(() =>
        resource(
          "items",
          write === "merge" ? { write, primaryKey, load } : { write, primaryKey, load },
        ),
      );

      expect(outcome).toBe(write === "merge" && primaryKey.length === 0 ? "TypeError" : "accepted");
    },
  );
});
