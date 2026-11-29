import { describe, expect, it } from "vite-plus/test";

import { readPath, selectRecords } from "./json.ts";

describe("readPath", () => {
  it("reads nested object paths", () => {
    expect(readPath({ meta: { next: "abc" } }, "meta.next")).toBe("abc");
  });

  it("returns undefined for missing paths and non-objects", () => {
    expect(readPath({ meta: [1] }, "meta.next")).toBeUndefined();
    expect(readPath("text", "a")).toBeUndefined();
  });
});

describe("selectRecords", () => {
  it("uses a top-level array as the records", () => {
    expect(selectRecords([{ id: 1 }], undefined)).toStrictEqual({
      kind: "records",
      records: [{ id: 1 }],
    });
  });

  it("finds the first array property when no dataPath is given", () => {
    expect(selectRecords({ total: 2, items: [{ id: 1 }], tags: [] }, undefined)).toStrictEqual({
      kind: "records",
      records: [{ id: 1 }],
    });
  });

  it("treats an object without arrays as a single record", () => {
    expect(selectRecords({ id: 1 }, undefined)).toStrictEqual({
      kind: "records",
      records: [{ id: 1 }],
    });
  });

  it("reads records at a dataPath, including a missing or null path as no records", () => {
    expect(selectRecords({ data: { rows: [{ id: 2 }] } }, "data.rows")).toStrictEqual({
      kind: "records",
      records: [{ id: 2 }],
    });
    expect(selectRecords({ data: null }, "data")).toStrictEqual({ kind: "records", records: [] });
    expect(selectRecords({ data: { id: 3 } }, "data")).toStrictEqual({
      kind: "records",
      records: [{ id: 3 }],
    });
  });

  it("rejects primitives and arrays of non-objects", () => {
    expect(selectRecords("ok", undefined)).toStrictEqual({
      kind: "invalid",
      message: "The response is not a JSON object or array.",
    });
    expect(selectRecords([1, 2], undefined)).toStrictEqual({
      kind: "invalid",
      message: "The response contains items that are not JSON objects.",
    });
    expect(selectRecords({ data: 5 }, "data")).toStrictEqual({
      kind: "invalid",
      message: 'The response at "data" is not an object or an array.',
    });
  });
});
