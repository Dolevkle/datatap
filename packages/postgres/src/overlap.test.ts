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

const waitingForLock = async (applicationName: string): Promise<number> => {
  const { rows } = await pool.query<{ readonly pid: number }>(
    `SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
    [applicationName],
  );

  return rows[0]?.pid ?? waitingForLock(applicationName);
};

const backendExists = async (pid: number) =>
  (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rows.length > 0;

const backendEnded = async (pid: number): Promise<true> =>
  (await backendExists(pid)) ? backendEnded(pid) : true;

const holdsAdvisoryLock = async (applicationName: string) => {
  const { rows } = await pool.query<{ readonly held: boolean }>(
    "SELECT count(*) > 0 AS held FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE application_name = $1 AND locktype = 'advisory' AND granted",
    [applicationName],
  );

  return rows[0]?.held;
};

const holdEventsLock = async (schema: string, connectionString = databaseUrl) => {
  const holder = createPipeline({
    name: "shop",
    batchSize: 1,
    destination: postgres({ connectionString, schema }),
  });
  const holderHasLock = Promise.withResolvers<void>();
  const releaseHolder = Promise.withResolvers<void>();
  const run = statuses(
    holder.run(
      eventsThenWait([{ id: 1 }, { id: 2 }], async () => {
        holderHasLock.resolve();
        await releaseHolder.promise;
      }),
    ),
  );

  await holderHasLock.promise;

  return {
    finish: async () => {
      releaseHolder.resolve();

      return run;
    },
  };
};

const runCancelledWhileWaiting = async (waiterPool: Pool, schema: string) => {
  const waiter = createPipeline({
    name: "shop",
    destination: postgres({ pool: waiterPool, schema }),
  });
  const controller = new AbortController();
  const outcome = waiter.run(eventsThenWait([{ id: 3 }]), { signal: controller.signal }).then(
    () => "loaded",
    (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
  );
  const waiterPid = await waitingForLock(schema);

  controller.abort();

  return { waiterPid, outcome: await outcome };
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

  it("rejects the waiting run as cancelled when no new connection can be opened", async () => {
    const schema = freshSchema();
    const url = new URL(databaseUrl);
    let connections = 0;
    const waiterPool = new Pool({
      host: url.hostname,
      port: Number(url.port),
      user: decodeURIComponent(url.username),
      database: url.pathname.slice(1),
      application_name: schema,
      password: async () => {
        connections += 1;

        if (connections > 1) {
          throw new Error("The database refuses new connections.");
        }

        return decodeURIComponent(url.password);
      },
    });
    const holder = await holdEventsLock(schema);

    const { outcome } = await runCancelledWhileWaiting(waiterPool, schema);
    const holderOutcome = await holder.finish();
    await waiterPool.end();

    expect({ outcome, holderOutcome, rows: await eventIds(schema) }).toStrictEqual({
      outcome: "cancelled",
      holderOutcome: [["events", "loaded"]],
      rows: ["1", "2"],
    });
  });

  it("ends the waiting backend while the holder still holds the lock, and frees the caller's pool", async () => {
    const schema = freshSchema();
    const holderName = `${schema}_holder`;
    const holderUrl = new URL(databaseUrl);
    holderUrl.searchParams.set("application_name", holderName);
    const waiterPool = new Pool({
      connectionString: databaseUrl,
      application_name: schema,
      max: 1,
    });
    const holder = await holdEventsLock(schema, holderUrl.href);

    const { waiterPid, outcome } = await runCancelledWhileWaiting(waiterPool, schema);
    const waiterBackendEnded = await backendEnded(waiterPid);
    const holderStillHoldsLock = await holdsAdvisoryLock(holderName);
    const later = await waiterPool.query<{ readonly pid: number; readonly message: string }>(
      "SELECT pg_backend_pid() AS pid, 'finished' AS message",
    );
    const holderOutcome = await holder.finish();
    await waiterPool.end();

    expect({
      outcome,
      waiterBackendEnded,
      holderStillHoldsLock,
      laterQuery: {
        sameBackend: later.rows[0]?.pid === waiterPid,
        message: later.rows[0]?.message,
      },
      holderOutcome,
    }).toStrictEqual({
      outcome: "cancelled",
      waiterBackendEnded: true,
      holderStillHoldsLock: true,
      laterQuery: { sameBackend: false, message: "finished" },
      holderOutcome: [["events", "loaded"]],
    });
  });

  it("rejects a lock request whose signal is already aborted and frees nothing it does not own", async () => {
    const schema = freshSchema();
    const connectionString = new URL(databaseUrl);
    connectionString.searchParams.set("application_name", schema);
    const destination = postgres({ connectionString: connectionString.href, schema });
    const holderConnection = await destination.connect();
    const holder = await holderConnection.begin();
    const waiterConnection = await destination.connect();
    const waiter = await waiterConnection.begin();
    const scope = { pipeline: "shop", resource: "events" };
    await holder.lockResource(scope, new AbortController().signal);

    const outcome = await waiter.lockResource(scope, AbortSignal.abort()).then(
      () => "locked",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await waiter.rollback();
    await waiterConnection.close();
    const { rows } = await pool.query<{ readonly held: boolean }>(
      "SELECT count(*) > 0 AS held FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE application_name = $1 AND locktype = 'advisory' AND granted",
      [schema],
    );
    await holder.rollback();
    await holderConnection.close();

    expect({ outcome, holderStillHoldsLock: rows[0]?.held }).toStrictEqual({
      outcome: "Cancelled while waiting for a lock.",
      holderStillHoldsLock: true,
    });
  });
});

const shopPipelineIn = (schema: string) =>
  createPipeline({
    name: "shop",
    batchSize: 1,
    destination: postgres({ connectionString: databaseUrl, schema }),
  });

describe("runs in different schemas", () => {
  it("does not wait for a resource lock that the same pipeline holds in another schema", async () => {
    const holderSchema = freshSchema();
    const otherSchema = freshSchema();
    const holderHasLock = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();

    const holderRun = statuses(
      shopPipelineIn(holderSchema).run(
        eventsThenWait([{ id: 1 }, { id: 2 }], async () => {
          holderHasLock.resolve();
          await releaseHolder.promise;
        }),
      ),
    );
    await holderHasLock.promise;
    const otherOutcome = await statuses(
      shopPipelineIn(otherSchema).run(eventsThenWait([{ id: 3 }])),
    );
    releaseHolder.resolve();

    expect({
      otherOutcome,
      holderOutcome: await holderRun,
      rows: await eventIds(otherSchema),
    }).toStrictEqual({
      otherOutcome: [["events", "loaded"]],
      holderOutcome: [["events", "loaded"]],
      rows: ["3"],
    });
  });
});
