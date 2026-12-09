import { describe, expect, it } from "@effect/vitest";
import { AdversarialText } from "@datatap/testing/generators";
import { Schema } from "effect";

import { keyspace } from "./names.ts";

const Part = Schema.Union([AdversarialText, Schema.Int, Schema.Boolean]);

const Parts = Schema.Array(Part).check(Schema.isMinLength(1), Schema.isMaxLength(4));

const unescape = (text: string) => text.replaceAll("%3A", ":").replaceAll("%25", "%");

const names = (keyPrefix: string | undefined) => {
  const keys = keyspace(keyPrefix);

  return [keys.row(["a:b", 1]), keys.state("a:b"), keys.index("t"), keys.stage("f00d")];
};

describe("the text of a Redis key", () => {
  it.prop(
    "splits back into its parts at each colon, so two different keys never share a text",
    [Parts],
    ([parts]) => {
      const entity = ["row", ...parts];

      expect(keyspace("shop").row(entity).split(":").map(unescape)).toStrictEqual([
        "shop",
        ...entity.map(String),
      ]);
    },
  );

  it.prop("is the same for a number and a bigint of the same value", [Schema.Int], ([id]) => {
    expect(keyspace(undefined).row(["row", BigInt(id)])).toBe(keyspace(undefined).row(["row", id]));
  });

  it("puts the keys of datatap under _datatap, with or without a key prefix", () => {
    expect({ prefixed: names("shop"), bare: names(undefined) }).toStrictEqual({
      prefixed: [
        "shop:a%3Ab:1",
        "shop:_datatap:state:a%3Ab",
        "shop:_datatap:keys:t",
        "shop:_datatap:stage:f00d",
      ],
      bare: ["a%3Ab:1", "_datatap:state:a%3Ab", "_datatap:keys:t", "_datatap:stage:f00d"],
    });
  });
});
