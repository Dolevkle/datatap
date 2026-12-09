import { datatap, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

import {
  backendEnded,
  eventsThenWait,
  holdEventsLock,
  holdsTableLock,
  statuses,
  waitingForLock,
} from "./locks.test-utils.ts";
import { mysql } from "./mysql.ts";
import { freshName, quoted, select, withPool } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

const Scenario = Schema.Struct({
  callersPools: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  ownPools: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
});

const countingPool = () => {
  const pool = createPool({ uri: mysqlUrl, connectionLimit: 1 });
  const opened = { connections: 0 };

  pool.on("connection", () => {
    opened.connections += 1;
  });

  return { pool, opened };
};

const startWaiter = (database: string, pool: Pool | undefined) => {
  const controller = new AbortController();
  const destination =
    pool === undefined ? mysql({ uri: mysqlUrl, database }) : mysql({ pool, database });
  const outcome = datatap({ destination })
    .run(eventsThenWait([{ id: 3 }]), { signal: controller.signal })
    .then(
      () => "loaded",
      (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
    );

  return { controller, outcome };
};

describe("runs cancelled while they wait for a table lock on MySQL", () => {
  it.effect.prop(
    "reject as cancelled without opening another connection, end their connections while the holder still holds the lock, and let the next run load",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const database = freshName("lock");

        await withPool(mysqlUrl, async (observer) => {
          const holder = await holdEventsLock(mysqlUrl, database);
          const callers = Array.from({ length: scenario.callersPools }, countingPool);
          const waiters = [
            ...callers.map(({ pool }) => startWaiter(database, pool)),
            ...Array.from({ length: scenario.ownPools }, () => startWaiter(database, undefined)),
          ];
          const ids: Array<number> = [];

          for (const _waiter of waiters) {
            ids.push(await waitingForLock(observer, database, ids));
          }

          for (const { controller } of waiters) {
            controller.abort();
          }

          const outcomes = await Promise.all(waiters.map(({ outcome }) => outcome));
          const backendsEnded = await Promise.all(ids.map((id) => backendEnded(observer, id)));
          const holderStillHoldsLock = await holdsTableLock(observer, database, "events");
          const connectionsOpened = callers.map(({ opened }) => opened.connections);
          const holderOutcome = await holder.finish();
          const nextRun = await statuses(
            datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(
              eventsThenWait([{ id: 4 }]),
            ),
          );
          const rows = await select(
            observer,
            `SELECT id FROM ${quoted(database)}.events ORDER BY id`,
          );

          await Promise.all(callers.map(async ({ pool }) => pool.end()));

          expect({
            outcomes,
            backendsEnded,
            holderStillHoldsLock,
            connectionsOpened,
            holderOutcome,
            nextRun,
            rows: rows.map((row) => String(row["id"])),
          }).toStrictEqual({
            outcomes: waiters.map(() => "cancelled"),
            backendsEnded: waiters.map(() => true),
            holderStillHoldsLock: true,
            connectionsOpened: callers.map(() => 1),
            holderOutcome: [["events", "loaded"]],
            nextRun: [["events", "loaded"]],
            rows: ["1", "2", "4"],
          });
        });
      }),
    { arbitrary: { runs: 2 } },
  );
});
