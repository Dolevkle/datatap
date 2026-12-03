import { datatap, resource, RunError } from "@datatap/core";
import type { LoadResult } from "@datatap/core";
import type { Pool } from "pg";

import { postgres } from "./postgres.ts";

export const statuses = (run: Promise<LoadResult>) =>
  run.then(
    (result) => result.resources.map(({ resource, status }) => [resource, status]),
    (error: unknown) =>
      error instanceof RunError
        ? [...error.resources.map(({ resource, status }) => [resource, status]), error.message]
        : String(error),
  );

export const eventsThenWait = (
  records: ReadonlyArray<{ readonly id: number }>,
  afterRecords: () => Promise<void> = async () => {},
) =>
  resource("events", {
    cursor: { field: "id" },
    async *load() {
      yield* records;
      await afterRecords();
    },
  });

export const waitingForLock = async (pool: Pool, applicationName: string): Promise<number> => {
  const { rows } = await pool.query<{ readonly pid: number }>(
    `SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
    [applicationName],
  );

  return rows[0]?.pid ?? waitingForLock(pool, applicationName);
};

export const backendEnded = async (pool: Pool, pid: number): Promise<true> =>
  (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rows.length > 0
    ? backendEnded(pool, pid)
    : true;

export const holdsAdvisoryLock = async (pool: Pool, applicationName: string) => {
  const { rows } = await pool.query<{ readonly held: boolean }>(
    "SELECT count(*) > 0 AS held FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE application_name = $1 AND locktype = 'advisory' AND granted",
    [applicationName],
  );

  return rows[0]?.held;
};

export const holdEventsLock = async (connectionString: string, schema: string) => {
  const holder = datatap({ batchSize: 1, destination: postgres({ connectionString, schema }) });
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
