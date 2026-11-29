import { describe, expect, it } from "vite-plus/test";

import type { Row } from "./destination.ts";
import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import { defineSource } from "./source.ts";

const withoutLoadId = (rows: ReadonlyArray<Row>) =>
  rows.map(({ _datatap_load_id: _loadId, ...row }) => row);

describe("createPipeline", () => {
  it("loads records from an async generator into a new table", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "github", destination });
    const issues = defineResource({
      name: "issues",
      async *load() {
        yield { id: 1, title: "Crash", author: { login: "ada" }, createdAt: new Date(0) };
        yield { id: 2, title: "Typo", labels: ["docs"] };
      },
    });

    const result = await pipeline.run(issues);

    expect(result.resources).toStrictEqual([
      {
        status: "loaded",
        resource: "issues",
        table: "issues",
        rowCount: 2,
        schemaChanges: [{ kind: "create-table", table: destination.tables()[0] }],
      },
    ]);
    expect(withoutLoadId(destination.rows("issues"))).toStrictEqual([
      {
        id: 1,
        title: "Crash",
        author__login: "ada",
        created_at: "1970-01-01T00:00:00.000Z",
        labels: null,
      },
      { id: 2, title: "Typo", author__login: null, created_at: null, labels: '["docs"]' },
    ]);
    expect(destination.rows("issues")[0]?.["_datatap_load_id"]).toBe(result.loadId);
  });

  it("accepts pages and plain iterables", async () => {
    const destination = memory();
    const users = defineResource({
      name: "users",
      load: () => [[{ id: 1 }, { id: 2 }], { id: 3 }],
    });

    await createPipeline({ name: "pages", destination, batchSize: 2 }).run([users]);

    expect(withoutLoadId(destination.rows("users"))).toStrictEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
  });

  it("loads every resource of a source into its own table", async () => {
    const destination = memory();
    const source = defineSource({
      name: "shop",
      resources: [
        defineResource({ name: "orders", load: () => [{ id: 1 }] }),
        defineResource({ name: "customers", tableName: "people", load: () => [{ id: 7 }] }),
      ],
    });

    const result = await createPipeline({ name: "shop", destination }).run(source);

    expect(result.resources.map(({ table }) => table)).toStrictEqual(["orders", "people"]);
    expect(destination.tables().map(({ name }) => name)).toStrictEqual(["orders", "people"]);
  });

  it("replaces a table's rows on every run", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "replace", destination });
    let run = 0;
    const plans = defineResource({
      name: "plans",
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }];
      },
    });

    await pipeline.run(plans);
    await pipeline.run(plans);

    expect(withoutLoadId(destination.rows("plans"))).toStrictEqual([{ id: 3 }]);
  });

  it("merges records by primary key, keeping the last version", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "merge", destination });
    let run = 0;
    const tickets = defineResource({
      name: "tickets",
      write: "merge",
      primaryKey: "id",
      load: () => {
        run += 1;

        return run === 1
          ? [
              { id: 1, status: "open" },
              { id: 2, status: "open" },
              { id: 1, status: "pending" },
            ]
          : [{ id: 2, status: "closed" }];
      },
    });

    await pipeline.run(tickets);
    await pipeline.run(tickets);

    expect(withoutLoadId(destination.rows("tickets"))).toStrictEqual([
      { id: 1, status: "pending" },
      { id: 2, status: "closed" },
    ]);
  });

  it("evolves the schema across runs without losing data", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "evolve", destination });
    let run = 0;
    const products = defineResource({
      name: "products",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1, price: 10 }] : [{ id: 2, price: "free", color: "red" }];
      },
    });

    await pipeline.run(products);
    const second = await pipeline.run(products);

    expect(second.resources[0]?.schemaChanges).toStrictEqual([
      {
        kind: "add-columns",
        table: destination.tables()[0],
        columns: [
          { name: "price__v_text", type: "text", primaryKey: false },
          { name: "color", type: "text", primaryKey: false },
        ],
      },
    ]);
    expect(withoutLoadId(destination.rows("products"))).toStrictEqual([
      { id: 1, price: 10, price__v_text: null, color: null },
      { id: 2, price: null, price__v_text: "free", color: "red" },
    ]);
  });
});

describe("incremental loading", () => {
  const changes = [
    { id: 1, updated_at: "2026-01-01" },
    { id: 2, updated_at: "2026-01-02" },
  ];

  it("passes the stored cursor to load and skips records it already has", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "sync", destination });
    const seen: Array<unknown> = [];
    const events = defineResource({
      name: "events",
      primaryKey: "id",
      incremental: { field: "updated_at", start: "2026-01-01" },
      load: ({ lastValue }) => {
        seen.push(lastValue);

        return changes;
      },
    });

    await pipeline.run(events);
    changes.push({ id: 3, updated_at: "2026-01-02" }, { id: 4, updated_at: "2026-01-03" });
    const second = await pipeline.run(events);

    expect(seen).toStrictEqual(["2026-01-01", "2026-01-02"]);
    expect(second.resources[0]?.rowCount).toBe(2);
    expect(withoutLoadId(destination.rows("events")).map(({ id }) => id)).toStrictEqual([
      1, 2, 3, 4,
    ]);
  });

  it("fails with a DataError when a record has no cursor", async () => {
    const pipeline = createPipeline({ name: "sync", destination: memory() });
    const events = defineResource({
      name: "events",
      incremental: { field: "updated_at" },
      load: () => [{ id: 1 }],
    });

    await expect(pipeline.run(events)).rejects.toMatchObject({
      _tag: "RunError",
      cause: { _tag: "DataError", resource: "events" },
    });
  });
});

describe("run options", () => {
  it("reports progress as resources start, batches load and resources commit", async () => {
    const events: Array<unknown> = [];
    const rows = defineResource({ name: "rows", load: () => [{ id: 1 }, { id: 2 }, { id: 3 }] });

    await createPipeline({ name: "progress", destination: memory(), batchSize: 2 }).run(rows, {
      onProgress: (event) => {
        events.push(event);
      },
    });

    expect(events).toStrictEqual([
      { kind: "resource-started", resource: "rows" },
      { kind: "batch-loaded", resource: "rows", rows: 2, totalRows: 2, estimatedTotal: undefined },
      { kind: "batch-loaded", resource: "rows", rows: 1, totalRows: 3, estimatedTotal: undefined },
      { kind: "resource-finished", resource: "rows", totalRows: 3 },
    ]);
  });

  it("reports the estimated total a resource sets", async () => {
    const events: Array<unknown> = [];
    const rows = defineResource({
      name: "rows",
      *load({ setEstimatedTotal }) {
        setEstimatedTotal(40);
        yield { id: 1 };
      },
    });

    await createPipeline({ name: "estimate", destination: memory() }).run(rows, {
      onProgress: (event) => {
        events.push(event);
      },
    });

    expect(events).toContainEqual({
      kind: "batch-loaded",
      resource: "rows",
      rows: 1,
      totalRows: 1,
      estimatedTotal: 40,
    });
  });

  it("keeps loading when onProgress throws", async () => {
    const destination = memory();

    const result = await createPipeline({ name: "progress", destination }).run(
      defineResource({ name: "rows", load: () => [{ id: 1 }] }),
      {
        onProgress: () => {
          throw new Error("UI not ready");
        },
      },
    );

    expect(result.resources[0]?.rowCount).toBe(1);
  });

  it("reloads everything on a full refresh, ignoring the stored incremental value", async () => {
    const destination = memory();
    const pipeline = createPipeline({ name: "refresh", destination });
    const seen: Array<unknown> = [];
    const events = defineResource({
      name: "events",
      incremental: { field: "at", start: 0 },
      load: ({ lastValue }) => {
        seen.push(lastValue);

        return [{ at: 1 }, { at: 2 }];
      },
    });

    await pipeline.run(events);
    const incremental = await pipeline.run(events);
    const refreshed = await pipeline.run(events, { fullRefresh: true });

    expect(seen).toStrictEqual([0, 2, 0]);
    expect(incremental.resources[0]?.rowCount).toBe(0);
    expect(refreshed.resources[0]?.rowCount).toBe(2);
    expect(withoutLoadId(destination.rows("events"))).toStrictEqual([{ at: 1 }, { at: 2 }]);
  });
});
