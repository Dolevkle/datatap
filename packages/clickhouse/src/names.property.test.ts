import { AdversarialText } from "@datatap/testing/generators";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { listPrefixes, markerName, parseObjectName, stageName } from "./names.ts";

const Letters = Schema.Array(Schema.Literals(["a", "_", "v", "1", "2", "9"])).check(
  Schema.isMaxLength(9),
);

const Hex = Schema.Array(
  Schema.Literals(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "a", "b", "c", "d", "e", "f"]),
).check(Schema.isMinLength(12), Schema.isMaxLength(12));

const Version = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }));

describe("object names", () => {
  it.prop(
    "parse back the marker and the stage they were built from",
    [Letters, AdversarialText, Version, Hex],
    ([letters, text, version, digits]) => {
      const transaction = digits.join("");

      for (const table of [letters.join(""), text]) {
        expect(parseObjectName(table, markerName(table, version))).toStrictEqual({
          kind: "marker",
          version,
        });
        expect(parseObjectName(table, stageName(table, version, transaction))).toStrictEqual({
          kind: "stage",
          version,
        });
      }
    },
  );

  it.prop(
    "never attribute an object of one table to another table",
    [Letters, Letters, Version, Hex],
    ([left, right, version, digits]) => {
      const table = left.join("");
      const other = right.join("");

      expect(
        table === other
          ? [undefined, undefined]
          : [
              parseObjectName(table, markerName(other, version)),
              parseObjectName(table, stageName(other, version, digits.join(""))),
            ],
      ).toStrictEqual([undefined, undefined]);
    },
    { arbitrary: { runs: 1000 } },
  );

  it.prop(
    "never attribute an object of a table that extends this table's name",
    [Letters, Letters, Version, Hex],
    ([base, suffix, version, digits]) => {
      const table = base.join("");
      const longer = `${table}__v${suffix.join("")}`;
      const transaction = digits.join("");

      expect([
        parseObjectName(table, markerName(longer, version)),
        parseObjectName(table, stageName(longer, version, transaction)),
        parseObjectName(longer, markerName(table, version)),
        parseObjectName(longer, stageName(table, version, transaction)),
      ]).toStrictEqual([undefined, undefined, undefined, undefined]);
    },
    { arbitrary: { runs: 500 } },
  );

  it.prop(
    "name a marker and a stage differently and start both with the listing prefixes",
    [AdversarialText, Version, Hex],
    ([table, version, digits]) => {
      const marker = markerName(table, version);
      const stage = stageName(table, version, digits.join(""));
      const prefixes = listPrefixes(table);

      expect([
        marker === stage,
        marker.startsWith(prefixes.marker),
        stage.startsWith(prefixes.stage),
      ]).toStrictEqual([false, true, true]);
    },
  );

  it.each([
    ["_datatap_state__orders__v", "a marker without a version"],
    ["_datatap_state__orders__v0", "version zero"],
    ["_datatap_state__orders__v01", "a version with a leading zero"],
    ["_datatap_state__orders__v1x", "a version with a suffix"],
    ["_datatap_stage__orders__v1", "a stage without a transaction"],
    ["_datatap_stage__orders__v1__abc", "a short transaction"],
    ["_datatap_stage__orders__v1__ABCDEF012345", "an upper case transaction"],
    ["_datatap_stage__orders__v1__0123456789abc", "a long transaction"],
    ["_datatap_stage__orders__v0__0123456789ab", "a stage of version zero"],
    ["orders", "the table itself"],
  ])("ignore %s, %s", (name) => {
    expect(parseObjectName("orders", name)).toBeUndefined();
  });
});
