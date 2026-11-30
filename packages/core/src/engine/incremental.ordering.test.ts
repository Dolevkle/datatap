import { describe, expect, it } from "vite-plus/test";

import { memory } from "../memory.ts";
import { createPipeline } from "../pipeline.ts";
import { defineResource } from "../resource.ts";

const twoRuns = async (
  first: ReadonlyArray<object>,
  second: ReadonlyArray<object>,
  start?: string,
) => {
  const destination = memory();
  const pipeline = createPipeline({ name: "ordering", destination });
  let page = first;
  const items = defineResource({
    name: "items",
    write: "merge",
    primaryKey: "id",
    incremental: start === undefined ? { field: "cursor" } : { field: "cursor", start },
    load: () => page,
  });

  await pipeline.run(items);
  page = second;
  await pipeline.run(items);

  return destination.tables().some(({ name }) => name === "items")
    ? destination.rows("items").map(({ id }) => id)
    : [];
};

describe("incremental cursor ordering", () => {
  it("keeps a later record whose timestamp uses a smaller UTC offset (DST fall-back)", async () => {
    const first = [{ id: 1, cursor: "2026-11-01T01:30:00-04:00" }];

    await expect(
      twoRuns(first, [...first, { id: 2, cursor: "2026-11-01T01:15:00-05:00" }]),
    ).resolves.toStrictEqual([1, 2]);
  });

  it("keeps a later record in the same second when the API trims a zero fraction", async () => {
    const first = [{ id: 1, cursor: "2026-03-01T10:00:00Z" }];

    await expect(
      twoRuns(first, [...first, { id: 2, cursor: "2026-03-01T10:00:00.5Z" }]),
    ).resolves.toStrictEqual([1, 2]);
  });

  it("keeps a Date record half a second after a start written without a fraction", async () => {
    await expect(
      twoRuns(
        [{ id: 1, cursor: new Date("2026-01-01T00:00:00.500Z") }],
        [],
        "2026-01-01T00:00:00Z",
      ),
    ).resolves.toStrictEqual([1]);
  });

  it("keeps a later record whose numeric string cursor has more digits", async () => {
    const first = [{ id: 9, cursor: "9" }];

    await expect(twoRuns(first, [...first, { id: 10, cursor: "10" }])).resolves.toStrictEqual([
      9, 10,
    ]);
  });

  it.each(["2026-01-01", "2026-01-01T00:00:00", "2026-01-01 00:00:00"])(
    "keeps zoned records after a start written as %s, read as UTC",
    async (start) => {
      await expect(
        twoRuns(
          [
            { id: 1, cursor: "2025-12-31T23:59:59Z" },
            { id: 2, cursor: "2026-01-01T00:00:00+00:00" },
            { id: 3, cursor: "2026-01-01T01:30:00+01:00" },
            { id: 4, cursor: "2026-03-01T00:00:00Z" },
          ],
          [],
          start,
        ),
      ).resolves.toStrictEqual([2, 3, 4]);
    },
  );

  it.each([
    ["a date", "2020-01-01"],
    ["a zone-less date-time", "2024-06-02T00:00:00"],
  ])("keeps a later zoned record after a run that loaded %s", async (_form, cursor) => {
    await expect(
      twoRuns(
        [
          { id: 1, cursor: "2024-06-01T00:00:00Z" },
          { id: 2, cursor },
        ],
        [{ id: 3, cursor: "2024-07-01T00:00:00Z" }],
      ),
    ).resolves.toStrictEqual([1, 2, 3]);
  });
});

describe("incremental cursor values that are not a number or a date", () => {
  it.each([
    ["a MySQL zero date-time", "0000-00-00 00:00:00", "2026-01-01 10:00:00", "2026-01-02 10:00:00"],
    ["a MySQL zero date", "0000-00-00", "2026-01-01", "2026-01-02"],
    ["an empty string", "", "2026-01-01", "2026-01-02"],
    ["an empty string among zoned timestamps", "", "2026-01-01T10:00:00Z", "2026-01-02T10:00:00Z"],
    ["a month that does not exist", "2026-13-01", "2026-01-01", "2026-01-02"],
    ["February 30", "2026-02-30", "2026-02-28", "2026-03-01T12:00:00Z"],
    ["April 31", "2026-04-31T10:00:00Z", "2026-04-01T10:00:00Z", "2026-04-30T12:00:00Z"],
    ["hour 24", "2026-01-01T24:00", "2026-01-01T10:00:00Z", "2026-01-01T23:00:00Z"],
  ])(
    "loads a record whose cursor is %s and still keeps later records",
    async (_label, sentinel, first, later) => {
      const firstRun = [
        { id: 1, cursor: sentinel },
        { id: 2, cursor: first },
      ];

      await expect(
        twoRuns(firstRun, [...firstRun, { id: 3, cursor: later }]),
      ).resolves.toStrictEqual([1, 2, 3]);
    },
  );
});

const permutations = <T>(values: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> =>
  values.length <= 1
    ? [values]
    : values.flatMap((value, index) =>
        permutations(values.toSpliced(index, 1)).map((rest) => [value, ...rest]),
      );

const storedCursorAndRerunRows = async (cursors: ReadonlyArray<string>) => {
  const pipeline = createPipeline({ name: "ordering", destination: memory() });
  const records = cursors.map((cursor, index) => ({ id: index, cursor }));
  let seenLastValue: unknown;
  const items = defineResource({
    name: "items",
    incremental: { field: "cursor" },
    load: ({ lastValue }) => {
      seenLastValue = lastValue;

      return records;
    },
  });

  await pipeline.run(items);
  const rerun = await pipeline.run(items);

  return { cursor: seenLastValue, rerunRows: rerun.resources[0]?.rowCount };
};

describe("incremental cursor ordering across kinds of values", () => {
  it.each([
    ["numbers and text", ["2", "10", "1a"], "10"],
    [
      "zoned and unzoned timestamps",
      ["2026-01-01T10:00:00+05:00", "2026-01-01T06:00:00Z", "2026-01-01T07:00:00"],
      "2026-01-01T07:00:00",
    ],
  ])("stores the same cursor for %s in any order", async (_kinds, values, highest) => {
    const outcomes = await Promise.all(permutations(values).map(storedCursorAndRerunRows));

    expect(outcomes).toStrictEqual(
      permutations(values).map(() => ({ cursor: highest, rerunRows: 0 })),
    );
  });
});
