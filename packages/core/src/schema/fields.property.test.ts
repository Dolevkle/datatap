import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { memory } from "../memory.ts";
import { createPipeline } from "../pipeline.ts";
import { defineResource } from "../resource.ts";
import { RunError } from "../run-error.ts";
import { LOAD_ID_COLUMN } from "./naming.ts";

type Leaf = "text" | "integer" | "double" | "null" | "list";

type Tree = Leaf | ReadonlyArray<readonly [string, Tree]>;

const COLLIDING_KEYS = [
  "fooBar",
  "foo_bar",
  "foo bar",
  "FOO_BAR",
  "foo",
  "bar",
  "URLPath",
  "url_path",
  "id",
  "_datatap_load_id",
  "café",
  "cafe\u0301",
  "имя",
  "1st",
  "__",
] as const;

const DISTINCT_SNAKE_KEYS = ["alpha", "beta", "gamma", "delta", "имя", "café"] as const;

const Leaf = Schema.Literals(["text", "integer", "double", "null", "list"]);

const treesWith = (keys: ReadonlyArray<string>) => {
  const Key = Schema.Literals(keys);
  const entriesOf = <S extends Schema.Top>(child: S) =>
    Schema.Array(Schema.Tuple([Key, child])).check(Schema.isMaxLength(4));
  const nodeOf = <S extends Schema.Top>(child: S) => Schema.Union([Leaf, entriesOf(child)]);

  return entriesOf(nodeOf(nodeOf(Leaf))).check(Schema.isMinLength(1));
};

type FieldValue = string | number | null | ReadonlyArray<string | number> | Fields;

interface Fields {
  readonly [key: string]: FieldValue;
}

const materialize = (tree: ReadonlyArray<readonly [string, Tree]>) => {
  const stored: Array<string | number> = [];
  let counter = 0;

  const leafValue = (leaf: Leaf) => {
    counter += 1;

    switch (leaf) {
      case "text":
        stored.push(`leaf ${counter}`);

        return `leaf ${counter}`;
      case "integer":
        stored.push(1000 + counter);

        return 1000 + counter;
      case "double":
        stored.push(counter + 0.5);

        return counter + 0.5;
      case "list":
        stored.push(JSON.stringify([counter, "x"]));

        return [counter, "x"];
      case "null":
        return null;
    }
  };

  const build = (entries: ReadonlyArray<readonly [string, Tree]>): Fields => {
    const fields = new Map<string, FieldValue>();

    for (const [key, value] of entries) {
      if (!fields.has(key)) {
        fields.set(key, typeof value === "string" ? leafValue(value) : build(value));
      }
    }

    return Object.fromEntries(fields);
  };

  return { record: build(tree), stored };
};

const sortedValues = (values: ReadonlyArray<unknown>) =>
  values.map((value) => JSON.stringify(value)).toSorted();

const loadOne = (record: Fields) =>
  Effect.promise(async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "flatten", destination });
    const outcome = await pipeline
      .run(defineResource({ name: "things", load: () => [record] }))
      .then(
        () => "loaded",
        (error: unknown) => (error instanceof RunError ? error.cause._tag : String(error)),
      );

    return outcome === "loaded"
      ? {
          outcome,
          values: destination.rows("things").flatMap((row) =>
            Object.entries(row)
              .filter(([column, value]) => column !== LOAD_ID_COLUMN && value !== null)
              .map(([, value]) => value),
          ),
        }
      : { outcome, values: [] };
  });

describe("flattening a record into columns", () => {
  it.effect.prop(
    "stores every non-null leaf exactly once, or fails the run with a DataError, never dropping one silently",
    [treesWith(COLLIDING_KEYS)],
    ([tree]) =>
      Effect.gen(function* () {
        const { record, stored } = materialize(tree);
        const { outcome, values } = yield* loadOne(record);

        expect({ outcome, values: sortedValues(values) }).toBeOneOf([
          { outcome: "loaded", values: sortedValues(stored) },
          { outcome: "DataError", values: [] },
        ]);
      }),
    { arbitrary: { runs: 150 } },
  );

  it.effect.prop(
    "loads every non-null leaf of a record whose field names are distinct snake_case",
    [treesWith(DISTINCT_SNAKE_KEYS)],
    ([tree]) =>
      Effect.gen(function* () {
        const { record, stored } = materialize(tree);
        const { outcome, values } = yield* loadOne(record);

        expect({ outcome, values: sortedValues(values) }).toStrictEqual({
          outcome: "loaded",
          values: sortedValues(stored),
        });
      }),
    { arbitrary: { runs: 50 } },
  );
});
