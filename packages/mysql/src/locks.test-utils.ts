import { datatap, resource, RunError } from "@datatap/core";
import type { LoadResult } from "@datatap/core";
import type { Pool } from "mysql2/promise";

import { mysql } from "./mysql.ts";
import { select } from "./readback.test-utils.ts";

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

export const waitingForLock = async (
  pool: Pool,
  database: string,
  known: ReadonlyArray<number>,
): Promise<number> => {
  const waiting = await select(
    pool,
    "SELECT id FROM performance_schema.processlist WHERE state = 'User lock' AND info LIKE ?",
    [`%GET_LOCK%'datatap-table', '${database}'%`],
  );
  const found = waiting.map((row) => Number(row["id"])).find((id) => !known.includes(id));

  return found ?? waitingForLock(pool, database, known);
};

export const backendEnded = async (pool: Pool, id: number): Promise<true> =>
  (await select(pool, "SELECT 1 FROM performance_schema.processlist WHERE id = ?", [String(id)]))
    .length > 0
    ? backendEnded(pool, id)
    : true;

export const holdsTableLock = async (pool: Pool, database: string, table: string) => {
  const [row] = await select(
    pool,
    "SELECT IS_USED_LOCK(SHA2(CONCAT_WS('/', 'datatap-table', ?, ?), 256)) AS holder",
    [database, table],
  );

  return row?.["holder"] !== null;
};

export const holdEventsLock = async (uri: string, database: string) => {
  const holder = datatap({ batchSize: 1, destination: mysql({ uri, database }) });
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
