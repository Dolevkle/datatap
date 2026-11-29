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
});
