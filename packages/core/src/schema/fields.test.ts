import { describe, expect, it } from "vite-plus/test";

import { flattenFields } from "./fields.ts";

const flatten = <Fields extends object>(record: Fields) =>
  Object.fromEntries(
    Array.from(flattenFields(Object.entries(record)), ({ column, field }) => [column, field]),
  );

describe("flattenFields", () => {
  it("classifies primitive values", () => {
    expect(
      flatten({
        title: "Fix bug",
        count: 3,
        ratio: 0.5,
        big: 12n,
        done: true,
        missing: null,
        absent: undefined,
      }),
    ).toStrictEqual({
      title: { kind: "value", type: "text", value: "Fix bug" },
      count: { kind: "value", type: "bigint", value: 3 },
      ratio: { kind: "value", type: "double", value: 0.5 },
      big: { kind: "value", type: "bigint", value: 12n },
      done: { kind: "value", type: "bool", value: true },
      missing: { kind: "null" },
      absent: { kind: "null" },
    });
  });

  it("detects ISO 8601 timestamps with a time zone in strings", () => {
    expect(
      flatten({
        utc: "2026-01-02T03:04:05Z",
        offset: "2026-01-02 03:04:05.123+02:00",
        dateOnly: "2026-01-02",
        noZone: "2026-01-02T03:04:05",
        impossible: "2026-13-45T03:04:05Z",
      }),
    ).toStrictEqual({
      utc: { kind: "value", type: "timestamp", value: "2026-01-02T03:04:05Z" },
      offset: { kind: "value", type: "timestamp", value: "2026-01-02 03:04:05.123+02:00" },
      date_only: { kind: "value", type: "text", value: "2026-01-02" },
      no_zone: { kind: "value", type: "text", value: "2026-01-02T03:04:05" },
      impossible: { kind: "value", type: "text", value: "2026-13-45T03:04:05Z" },
    });
  });

  it("stores dates as ISO timestamps", () => {
    expect(flatten({ at: new Date("2026-01-02T03:04:05.000Z") })).toStrictEqual({
      at: { kind: "value", type: "timestamp", value: "2026-01-02T03:04:05.000Z" },
    });
  });

  it("flattens nested objects and stores arrays as JSON", () => {
    expect(
      flatten({ author: { login: "ada", stats: { stars: 2 } }, tags: ["a", 1n] }),
    ).toStrictEqual({
      author__login: { kind: "value", type: "text", value: "ada" },
      author__stats__stars: { kind: "value", type: "bigint", value: 2 },
      tags: { kind: "value", type: "json", value: '["a","1"]' },
    });
  });

  it("stores objects nested deeper than five levels as JSON", () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };

    expect(flatten(deep)).toStrictEqual({
      a__b__c__d__e__f: { kind: "value", type: "json", value: '{"g":1}' },
    });
  });

  it("treats non-finite numbers as null", () => {
    expect(flatten({ value: Number.NaN, other: Number.POSITIVE_INFINITY })).toStrictEqual({
      value: { kind: "null" },
      other: { kind: "null" },
    });
  });

  it("reports values it cannot store", () => {
    const cyclic: Array<unknown> = [];

    cyclic.push(cyclic);

    expect(
      flatten({ fn: () => 1, when: new Date("nope"), cyclic, symbol: Symbol("s") }),
    ).toStrictEqual({
      fn: { kind: "unsupported", description: "a value of type function" },
      when: { kind: "unsupported", description: "an invalid Date" },
      cyclic: { kind: "unsupported", description: "a value that cannot be serialized to JSON" },
      symbol: { kind: "unsupported", description: "a value of type symbol" },
    });
  });
});
