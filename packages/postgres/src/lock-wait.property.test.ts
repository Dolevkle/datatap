import { datatap, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Pool } from "pg";
import { inject } from "vite-plus/test";

import {
  backendEnded,
  eventsThenWait,
  holdEventsLock,
  holdsAdvisoryLock,
  statuses,
  waitingForLock,
} from "./locks.test-utils.ts";
import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

const Scenario = Schema.Struct({
  callersPools: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  ownPools: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
});

const withApplicationName = (name: string) => {
  const url = new URL(databaseUrl);
  url.searchParams.set("application_name", name);

  return url.href;
};

const poolRefusingNewConnections = (name: string) => {
  const url = new URL(databaseUrl);
  let connections = 0;

  return new Pool({
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    database: url.pathname.slice(1),
    application_name: name,
    max: 1,
    password: async () => {
      connections += 1;

      if (connections > 1) {
        throw new Error("The database refuses new connections.");
      }

      return decodeURIComponent(url.password);
    },
  });
};

const startWaiter = (schema: string, name: string, pool: Pool | undefined) => {
  const controller = new AbortController();
  const destination =
    pool === undefined
      ? postgres({ connectionString: withApplicationName(name), schema })
      : postgres({ pool, schema });
  const outcome = datatap({ destination })
    .run(eventsThenWait([{ id: 3 }]), { signal: controller.signal })
    .then(
      () => "loaded",
      (error: unknown) => (error instanceof RunError ? error.kind : String(error)),
    );

  return { name, pool, controller, outcome };
};

describe("runs cancelled while they wait for a table lock on Postgres", () => {
  it.effect.prop(
    "reject as cancelled without opening a connection, end their backends while the holder still holds the lock, leave no client in the caller's pool, and let the next run load",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const schema = `lock_${crypto.randomUUID().replaceAll("-", "")}`;
        const holderName = `${schema}_holder`;
        const observer = new Pool({ connectionString: databaseUrl });
        const holder = await holdEventsLock(withApplicationName(holderName), schema);
        const pools = [
          ...Array.from({ length: scenario.callersPools }, (_, index) => {
            const name = `${schema}_caller_${index}`;

            return { name, pool: poolRefusingNewConnections(name) };
          }),
          ...Array.from({ length: scenario.ownPools }, (_, index) => ({
            name: `${schema}_own_${index}`,
            pool: undefined,
          })),
        ];
        const waiters = [];
        const pids = [];

        for (const { name, pool } of pools) {
          waiters.push(startWaiter(schema, name, pool));
          pids.push(await waitingForLock(observer, name));
        }

        for (const { controller } of waiters) {
          controller.abort();
        }

        const outcomes = await Promise.all(waiters.map(({ outcome }) => outcome));
        const backendsEnded = await Promise.all(pids.map((pid) => backendEnded(observer, pid)));
        const holderStillHoldsLock = await holdsAdvisoryLock(observer, holderName);
        const clientsInCallersPools = waiters.flatMap(({ pool }) =>
          pool === undefined ? [] : [pool.totalCount],
        );
        const holderOutcome = await holder.finish();
        const nextRun = await statuses(
          datatap({ destination: postgres({ connectionString: databaseUrl, schema }) }).run(
            eventsThenWait([{ id: 4 }]),
          ),
        );
        const { rows } = await observer.query<{ readonly id: string }>(
          `SELECT id::text AS id FROM "${schema}".events ORDER BY id`,
        );

        await Promise.all(waiters.map(async ({ pool }) => pool?.end()));
        await observer.end();

        expect({
          outcomes,
          backendsEnded,
          holderStillHoldsLock,
          clientsInCallersPools,
          holderOutcome,
          nextRun,
          rows: rows.map(({ id }) => id),
        }).toStrictEqual({
          outcomes: pools.map(() => "cancelled"),
          backendsEnded: pools.map(() => true),
          holderStillHoldsLock: true,
          clientsInCallersPools: Array.from({ length: scenario.callersPools }, () => 0),
          holderOutcome: [["events", "loaded"]],
          nextRun: [["events", "loaded"]],
          rows: ["1", "2", "4"],
        });
      }),
    { arbitrary: { runs: 2 } },
  );
});
