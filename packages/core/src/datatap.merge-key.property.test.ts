import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { datatap } from "./datatap.ts";
import { memory } from "./memory.ts";
import { resource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const Key = Schema.Array(Schema.Literals(["a", "b", "c"])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(3),
);

type Column = (typeof Key.Type)[number];

const distinct = (key: ReadonlyArray<Column>) => [...new Set(key)];

const sameColumns = (left: ReadonlyArray<Column>, right: ReadonlyArray<Column>) =>
  left.length === right.length && left.every((column) => right.includes(column));

const merging = (key: ReadonlyArray<Column>, version: number) =>
  resource("items", {
    write: "merge",
    primaryKey: key,
    load: () => [{ a: 1, b: 2, c: 3, version }],
  });

describe("a merge table", () => {
  it.effect.prop(
    "loads under the same key columns in any order, and refuses any other key as data while keeping its rows",
    [Key, Key],
    ([stored, next]) =>
      Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const storedKey = distinct(stored);
        const nextKey = distinct(next);

        await tap.run(merging(storedKey, 1));

        const outcome = await tap.run(merging(nextKey, 2)).then(
          () => "loaded",
          (error: unknown) =>
            error instanceof RunError && error.message.includes("cannot change to")
              ? error.cause._tag
              : String(error),
        );
        const versions = destination.rows("items").map((row) => row["version"]);

        expect({ outcome, versions }).toStrictEqual(
          sameColumns(storedKey, nextKey)
            ? { outcome: "loaded", versions: [2] }
            : { outcome: "DataError", versions: [1] },
        );
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});
