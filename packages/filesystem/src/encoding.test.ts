import type { Row, TableSchema } from "@datatap/core";
import { parquetReadObjects } from "hyparquet";
import { describe, expect, it } from "vite-plus/test";

import { createEncoder } from "./encoding.ts";

const mixed: TableSchema = {
  name: "mixed",
  writeDisposition: "append",
  columns: [
    { name: "label", type: "text", primaryKey: false },
    { name: "amount", type: "double", primaryKey: false },
    { name: "count", type: "bigint", primaryKey: false },
    { name: "flag", type: "bool", primaryKey: false },
    { name: "at", type: "timestamp", primaryKey: false },
    { name: "tags", type: "json", primaryKey: false },
  ],
};

const encodeParquet = async (rows: ReadonlyArray<Row>) => {
  const encoder = createEncoder("parquet", mixed, false);
  const body = await encoder.encode(mixed, rows);
  const footer = await encoder.finish();
  const buffer = new ArrayBuffer(body.length + footer.length);
  new Uint8Array(buffer).set(body);
  new Uint8Array(buffer).set(footer, body.length);

  return parquetReadObjects({ file: buffer, utf8: true });
};

describe("parquet encoder", () => {
  it("widens values to their column type and writes missing values as null", async () => {
    expect(
      await encodeParquet([
        { label: 7, amount: 3n, count: 4, flag: true, at: "2026-01-02 03:04:05Z", tags: "[1]" },
        { label: null, amount: null, count: null, flag: null, at: null, tags: null },
        {},
      ]),
    ).toStrictEqual([
      {
        label: "7",
        amount: 3,
        count: 4n,
        flag: true,
        at: new Date("2026-01-02T03:04:05Z"),
        tags: [1],
      },
      { label: null, amount: null, count: null, flag: null, at: null, tags: null },
      { label: null, amount: null, count: null, flag: null, at: null, tags: null },
    ]);
  });

  it("keeps JSON object keys that name an object's prototype", async () => {
    const object = '{"__proto__":{"admin":true},"list":[{"__proto__":1}]}';
    const array = '[[{"__proto__":2}]]';

    expect(await encodeParquet([{ tags: object }, { tags: array }])).toStrictEqual([
      { label: null, amount: null, count: null, flag: null, at: null, tags: JSON.parse(object) },
      { label: null, amount: null, count: null, flag: null, at: null, tags: JSON.parse(array) },
    ]);
  });

  it.each([
    ["a fraction in a bigint column", { count: 1.5 }],
    ["a string in a bigint column", { count: "4" }],
    ["a string in a double column", { amount: "3" }],
    ["a string in a bool column", { flag: "true" }],
    ["a number in a bool column", { flag: 1 }],
    ["a word in a timestamp column", { at: "yesterday" }],
    ["a number in a timestamp column", { at: 1_700_000_000 }],
    ["text that is not JSON in a json column", { tags: "{" }],
  ])("refuses %s", async (_case, row) => {
    await expect(encodeParquet([row])).rejects.toMatchObject({
      _tag: "UnwritableValue",
      table: "mixed",
      column: Object.keys(row)[0],
    });
  });
});

describe("JSON Lines encoder", () => {
  it("writes one line per row in column order with json columns embedded", async () => {
    const encoder = createEncoder("jsonl", mixed, false);
    const body = await encoder.encode(mixed, [
      { label: "a", amount: 1.5, count: 9_007_199_254_740_993n, tags: '["infra"]' },
      { label: null },
    ]);

    expect(new TextDecoder().decode(body)).toBe(
      [
        '{"label":"a","amount":1.5,"count":9007199254740993,"flag":null,"at":null,"tags":["infra"]}',
        '{"label":null,"amount":null,"count":null,"flag":null,"at":null,"tags":null}',
        "",
      ].join("\n"),
    );
    expect(await encoder.finish()).toStrictEqual(new Uint8Array());
  });
});
