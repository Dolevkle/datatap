import { datatap, resource, RunError } from "@datatap/core";
import type { Destination } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { duckdb } from "./duckdb.ts";
import {
  aroundClaim,
  connectionCount,
  fileDatabase,
  memoryDatabase,
  select,
} from "./duckdb.test-utils.ts";

const Kind = Schema.Literals(["instance", "path"]);

const openDatabase = (kind: typeof Kind.Type) =>
  Effect.gen(function* () {
    if (kind === "instance") {
      const { instance, connection } = yield* memoryDatabase;

      return { destination: () => duckdb({ instance }), connection };
    }

    const { path, connection } = yield* fileDatabase;

    return { destination: () => duckdb({ path }), connection };
  });

const eventsOf = (id: number) => resource("events", { load: () => [{ id }] });

const holdingClaim = (inner: Destination, holding: () => void, release: Promise<void>) =>
  aroundClaim(inner, async (_table, claim) => {
    const state = await claim();

    holding();
    await release;

    return state;
  });

const announcingClaimed = (inner: Destination, claimed: () => void) =>
  aroundClaim(inner, async (_table, claim) => {
    const state = await claim();

    claimed();

    return state;
  });

const eventIds = (connection: Parameters<typeof select>[0]) =>
  Effect.promise(() => select(connection, "SELECT id FROM events ORDER BY id"));

describe("overlapping runs on DuckDB", () => {
  it.effect.prop(
    "do not make runs of different tables wait for each other",
    [Kind],
    ([kind]) =>
      Effect.gen(function* () {
        const { destination, connection } = yield* openDatabase(kind);
        const firstHolds = Promise.withResolvers<void>();
        const secondClaimed = Promise.withResolvers<void>();
        const first = holdingClaim(destination(), firstHolds.resolve, secondClaimed.promise);
        const second = announcingClaimed(destination(), secondClaimed.resolve);

        yield* Effect.promise(async () => {
          const firstRun = datatap({ destination: first }).run(
            resource("first", { load: () => [{ id: 1 }] }),
          );

          await firstHolds.promise;
          await Promise.all([
            firstRun,
            datatap({ destination: second }).run(resource("second", { load: () => [{ id: 2 }] })),
          ]);
        });

        expect(
          yield* Effect.promise(() =>
            select(connection, "SELECT table_name FROM _datatap_state ORDER BY table_name"),
          ),
        ).toStrictEqual([{ table_name: "first" }, { table_name: "second" }]);
      }),
    { arbitrary: { runs: 6 } },
  );

  it.effect("do not make runs of one table on different in-memory databases wait", () =>
    Effect.gen(function* () {
      const left = yield* memoryDatabase;
      const right = yield* memoryDatabase;
      const leftHolds = Promise.withResolvers<void>();
      const rightClaimed = Promise.withResolvers<void>();
      const leftRun = datatap({
        destination: holdingClaim(
          duckdb({ instance: left.instance }),
          leftHolds.resolve,
          rightClaimed.promise,
        ),
      }).run(eventsOf(1));

      yield* Effect.promise(() => leftHolds.promise);
      yield* Effect.promise(() =>
        datatap({
          destination: announcingClaimed(
            duckdb({ instance: right.instance }),
            rightClaimed.resolve,
          ),
        }).run(eventsOf(2)),
      );
      yield* Effect.promise(() => leftRun);

      expect(yield* eventIds(left.connection)).toStrictEqual([{ id: "1" }]);
      expect(yield* eventIds(right.connection)).toStrictEqual([{ id: "2" }]);
    }),
  );

  it.effect("do not make runs of one table on different database files wait", () =>
    Effect.gen(function* () {
      const left = yield* fileDatabase;
      const right = yield* fileDatabase;
      const leftHolds = Promise.withResolvers<void>();
      const rightClaimed = Promise.withResolvers<void>();
      const leftRun = datatap({
        destination: holdingClaim(
          duckdb({ path: left.path }),
          leftHolds.resolve,
          rightClaimed.promise,
        ),
      }).run(eventsOf(1));

      yield* Effect.promise(() => leftHolds.promise);
      yield* Effect.promise(() =>
        datatap({
          destination: announcingClaimed(duckdb({ path: right.path }), rightClaimed.resolve),
        }).run(eventsOf(2)),
      );
      yield* Effect.promise(() => leftRun);

      expect(yield* eventIds(left.connection)).toStrictEqual([{ id: "1" }]);
      expect(yield* eventIds(right.connection)).toStrictEqual([{ id: "2" }]);
    }),
  );

  it.effect.prop(
    "let a run that waits for a table lock be cancelled, without leaking the lock or a connection",
    [Kind],
    ([kind]) =>
      Effect.gen(function* () {
        const { destination, connection } = yield* openDatabase(kind);
        const observed = yield* Effect.promise(async () => {
          const baseline = await connectionCount(connection);
          const firstHolds = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const secondClaiming = Promise.withResolvers<void>();
          const cancel = new AbortController();
          const first = datatap({
            destination: holdingClaim(destination(), firstHolds.resolve, release.promise),
          }).run(eventsOf(1));

          await firstHolds.promise;

          const second = datatap({
            destination: aroundClaim(destination(), (_table, claim) => {
              secondClaiming.resolve();

              return claim();
            }),
          })
            .run(eventsOf(2), { signal: cancel.signal })
            .then(
              () => "resolved",
              (error: unknown) => (error instanceof RunError ? error.kind : "unexpected"),
            );

          await secondClaiming.promise;
          cancel.abort();

          const outcome = await second;

          release.resolve();
          await first;
          await datatap({ destination: destination() }).run(eventsOf(3));

          return { baseline, outcome };
        });

        expect(observed.outcome).toBe("cancelled");
        expect(yield* eventIds(connection)).toStrictEqual([{ id: "1" }, { id: "3" }]);
        expect(yield* Effect.promise(() => connectionCount(connection))).toBe(observed.baseline);
      }),
    { arbitrary: { runs: 4 } },
  );
});
