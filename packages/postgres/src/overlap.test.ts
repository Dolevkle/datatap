import { createPipeline, defineResource, RunError } from "@datatap/core";
import type { LoadResult } from "@datatap/core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl });
});

afterAll(async () => {
  await pool.end();
});

const freshSchema = () => `audit_${crypto.randomUUID().replaceAll("-", "")}`;

const statuses = (run: Promise<LoadResult>) =>
  run.then(
    (result) => result.resources.map(({ resource, status }) => [resource, status]),
    (error: unknown) =>
      error instanceof RunError
        ? [...error.resources.map(({ resource, status }) => [resource, status]), error.message]
        : String(error),
  );

const storedEntry = async (schema: string, pipeline: string, resource: string) => {
  const { rows } = await pool.query<{ readonly cursor: string | null; readonly table: boolean }>(
    `SELECT state #>> ARRAY['resources', $2, 'incremental', 'lastValue'] AS cursor, jsonb_exists(state -> 'tables', $2) AS table FROM "${schema}"._datatap_state WHERE pipeline_name = $1`,
    [pipeline, resource],
  );

  return rows[0];
};

const eventIds = async (schema: string) =>
  (
    await pool.query<{ readonly id: string }>(
      `SELECT id::text AS id FROM "${schema}".events ORDER BY id`,
    )
  ).rows.map(({ id }) => id);

describe("overlapping runs of one pipeline", () => {
  it("keeps the events cursor and table when an overlapping run commits catalog", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "shop",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });
    const run2HasReadState = Promise.withResolvers<void>();
    const run1Finished = Promise.withResolvers<void>();
    const events = defineResource({
      name: "events",
      incremental: { field: "id" },
      load: () => [{ id: 1 }, { id: 2 }],
    });
    const catalog = defineResource({
      name: "catalog",
      write: "replace",
      async *load() {
        run2HasReadState.resolve();
        await run1Finished.promise;
        yield { sku: "a" };
      },
    });

    const run2 = statuses(pipeline.run(catalog));
    await run2HasReadState.promise;
    const run1 = await statuses(pipeline.run(events));
    run1Finished.resolve();
    const run2Result = await run2;

    const eventsEntry = await storedEntry(schema, "shop", "events");
    const rerun = await statuses(pipeline.run(events));

    expect({ run1, run2Result, eventsEntry, rerun, rows: await eventIds(schema) }).toStrictEqual({
      run1: [["events", "loaded"]],
      run2Result: [["catalog", "loaded"]],
      eventsEntry: { cursor: "2", table: true },
      rerun: [["events", "loaded"]],
      rows: ["1", "2"],
    });
  });

  it("lets the next run succeed after two overlapping runs of the whole pipeline", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "shop",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });
    const run1InCatalog = Promise.withResolvers<void>();
    const releaseRun1 = Promise.withResolvers<void>();
    const run2InEvents = Promise.withResolvers<void>();
    const run1Finished = Promise.withResolvers<void>();
    let eventLoads = 0;
    let catalogLoads = 0;
    const events = defineResource({
      name: "events",
      incremental: { field: "id" },
      async *load() {
        eventLoads += 1;

        if (eventLoads === 2) {
          run2InEvents.resolve();
          await run1Finished.promise;
        }

        yield { id: 1 };
        yield { id: 2 };
      },
    });
    const catalog = defineResource({
      name: "catalog",
      write: "replace",
      async *load() {
        catalogLoads += 1;

        if (catalogLoads === 1) {
          run1InCatalog.resolve();
          await releaseRun1.promise;
        }

        yield { sku: "a" };
      },
    });

    const run1 = statuses(pipeline.run([events, catalog]));
    await run1InCatalog.promise;
    const run2 = statuses(pipeline.run([events, catalog]));
    await run2InEvents.promise;
    releaseRun1.resolve();
    const run1Result = await run1;
    run1Finished.resolve();
    const run2Result = await run2;

    const catalogEntry = await storedEntry(schema, "shop", "catalog");
    const nextRun = await statuses(pipeline.run([events, catalog]));

    expect({ run1Result, run2Result, catalogEntry, nextRun }).toStrictEqual({
      run1Result: [
        ["events", "loaded"],
        ["catalog", "loaded"],
      ],
      run2Result: [
        ["events", "loaded"],
        ["catalog", "loaded"],
      ],
      catalogEntry: { cursor: null, table: true },
      nextRun: [
        ["events", "loaded"],
        ["catalog", "loaded"],
      ],
    });
  });

  it("loads each append record once when two runs of the same resource overlap", async () => {
    const schema = freshSchema();
    const pipeline = createPipeline({
      name: "shop",
      destination: postgres({ connectionString: databaseUrl, schema }),
    });
    const api = [{ id: 1 }, { id: 2 }];
    const run2HasReadState = Promise.withResolvers<void>();
    const run1Finished = Promise.withResolvers<void>();
    let loads = 0;
    const events = defineResource({
      name: "events",
      incremental: { field: "id" },
      async *load() {
        loads += 1;

        if (loads === 2) {
          run2HasReadState.resolve();
          await run1Finished.promise;
        }

        yield* api;
      },
    });

    await pipeline.run(events);
    api.push({ id: 3 });

    const run2 = statuses(pipeline.run(events));
    await run2HasReadState.promise;
    await pipeline.run(events);
    run1Finished.resolve();
    await run2;

    expect(await eventIds(schema)).toStrictEqual(["1", "2", "3"]);
  });

  it("lets runs that start together on a fresh schema all connect", async () => {
    const schema = freshSchema();
    const events = defineResource({ name: "events", load: () => [{ id: 1 }] });
    const runs = Array.from({ length: 8 }, () =>
      statuses(
        createPipeline({
          name: "shop",
          destination: postgres({ connectionString: databaseUrl, schema }),
        }).run(events),
      ),
    );

    expect(await Promise.all(runs)).toStrictEqual(
      Array.from({ length: 8 }, () => [["events", "loaded"]]),
    );
  });
});

const eventsThenWait = (
  records: ReadonlyArray<{ readonly id: number }>,
  afterRecords: () => Promise<void> = async () => {},
) =>
  defineResource({
    name: "events",
    incremental: { field: "id" },
    async *load() {
      yield* records;
      await afterRecords();
    },
  });

const waitingForLock = async (applicationName: string): Promise<void> => {
  const { rows } = await pool.query(
    `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
    [applicationName],
  );

  return rows.length > 0 ? undefined : waitingForLock(applicationName);
};

describe("cancelling a run that waits for a resource lock", () => {
  it("rejects the waiting run as cancelled while the holder keeps running", async () => {
    const schema = freshSchema();
    const waiterPool = new Pool({ connectionString: databaseUrl, application_name: schema });
    const holder = createPipeline({
      name: "shop",
      batchSize: 1,
      destination: postgres({ connectionString: databaseUrl, schema }),
    });
    const waiter = createPipeline({
      name: "shop",
      destination: postgres({ pool: waiterPool, schema }),
    });
    const holderHasLock = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();

    const holderRun = statuses(
      holder.run(
        eventsThenWait([{ id: 1 }, { id: 2 }], async () => {
          holderHasLock.resolve();
          await releaseHolder.promise;
        }),
      ),
    );
    await holderHasLock.promise;
    const controller = new AbortController();
    const waiterRun = waiter.run(eventsThenWait([{ id: 3 }]), { signal: controller.signal }).then(
      () => "loaded",
      (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
    );
    await waitingForLock(schema);
    controller.abort();
    const waiterOutcome = await waiterRun;
    releaseHolder.resolve();
    const holderOutcome = await holderRun;
    await waiterPool.end();

    expect({ waiterOutcome, holderOutcome, rows: await eventIds(schema) }).toStrictEqual({
      waiterOutcome: "cancelled",
      holderOutcome: [["events", "loaded"]],
      rows: ["1", "2"],
    });
  });
});
