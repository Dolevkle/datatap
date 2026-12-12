import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";

import { duckdb } from "./duckdb.ts";
import {
  fileDatabase,
  memoryDatabase,
  select,
  selectInOtherProcess,
  temporaryDirectory,
} from "./duckdb.test-utils.ts";

describe("duckdb destination", () => {
  it.effect("creates tables with native column types and writes typed rows", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const events = resource("events", {
        load: () => [
          {
            id: 9_007_199_254_740_993n,
            title: "Deploy",
            ok: true,
            score: 1.5,
            at: "2026-01-02T03:04:05.123456Z",
            payload: { tags: ["a"] },
            labels: ["x", "y"],
          },
        ],
      });

      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(events));

      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'events' ORDER BY ordinal_position",
          ),
        ),
      ).toStrictEqual([
        { column_name: "_datatap_load_id", data_type: "VARCHAR" },
        { column_name: "id", data_type: "BIGINT" },
        { column_name: "title", data_type: "VARCHAR" },
        { column_name: "ok", data_type: "BOOLEAN" },
        { column_name: "score", data_type: "DOUBLE" },
        { column_name: "at", data_type: "TIMESTAMP WITH TIME ZONE" },
        { column_name: "payload__tags", data_type: "JSON" },
        { column_name: "labels", data_type: "JSON" },
      ]);
      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            'SELECT id, ok, score, epoch_us("at") AS at_us, CAST(payload__tags AS TEXT) AS tags, CAST(labels AS TEXT) AS labels FROM events',
          ),
        ),
      ).toStrictEqual([
        {
          id: "9007199254740993",
          ok: true,
          score: 1.5,
          at_us: "1767323045123456",
          tags: '["a"]',
          labels: '["x","y"]',
        },
      ]);
    }),
  );

  it.effect("upserts merge tables by primary key", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const tap = datatap({ destination: duckdb({ instance }) });
      let run = 0;
      const tickets = resource("tickets", {
        write: "merge",
        primaryKey: "id",
        load: () => {
          run += 1;

          return run === 1
            ? [
                { id: 1, status: "open" },
                { id: 2, status: "open" },
              ]
            : [{ id: 1, status: "closed" }];
        },
      });

      yield* Effect.promise(() => tap.run(tickets));
      yield* Effect.promise(() => tap.run(tickets));

      expect(
        yield* Effect.promise(() =>
          select(connection, "SELECT id, status FROM tickets ORDER BY id"),
        ),
      ).toStrictEqual([
        { id: "1", status: "closed" },
        { id: "2", status: "open" },
      ]);
    }),
  );

  it.effect("deletes marked rows by a composite key, keeping a re-created key", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const tap = datatap({ destination: duckdb({ instance }) });
      let run = 0;
      const pages = resource("pages", {
        write: "merge",
        primaryKey: ["tenant", "slug"],
        deleted: (record: { readonly gone: boolean }) => record.gone,
        load: () => {
          run += 1;

          return run === 1
            ? [
                { tenant: 9_007_199_254_740_993n, slug: "a", gone: false },
                { tenant: 9_007_199_254_740_993n, slug: "b", gone: false },
                { tenant: 9_007_199_254_740_994n, slug: "a", gone: false },
              ]
            : [
                { tenant: 9_007_199_254_740_993n, slug: "a", gone: true },
                { tenant: 9_007_199_254_740_994n, slug: "b", gone: true },
                { tenant: 9_007_199_254_740_994n, slug: "a", gone: true },
                { tenant: 9_007_199_254_740_994n, slug: "a", gone: false },
              ];
        },
      });

      yield* Effect.promise(() => tap.run(pages));
      const second = yield* Effect.promise(() => tap.run(pages));

      expect(second.resources[0]?.deletedCount).toBe(3);
      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            "SELECT CAST(tenant AS VARCHAR) AS tenant, slug FROM pages ORDER BY tenant, slug",
          ),
        ),
      ).toStrictEqual([
        { tenant: "9007199254740993", slug: "b" },
        { tenant: "9007199254740994", slug: "a" },
      ]);
    }),
  );

  it.effect("rejects a NULL primary key in merge tables", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const tags = resource("tags", {
        write: "merge",
        primaryKey: "slug",
        load: () => [{ slug: "a" }],
      });

      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(tags));

      yield* Effect.promise(() =>
        expect(connection.run("INSERT INTO tags (slug) VALUES (NULL)")).rejects.toThrow(
          /NOT NULL constraint failed: tags\.slug/,
        ),
      );
    }),
  );

  it.effect("orders timestamps with different UTC offsets chronologically", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const events = resource("events", {
        load: () => [
          { id: 1, at: "2026-01-02T03:04:05+02:00" },
          { id: 2, at: "2026-01-02T02:00:00Z" },
          { id: 3, at: "2026-01-01T21:30:00-05:00" },
        ],
      });

      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(events));

      expect(
        yield* Effect.promise(() => select(connection, 'SELECT id FROM events ORDER BY "at"')),
      ).toStrictEqual([{ id: "1" }, { id: "2" }, { id: "3" }]);
    }),
  );

  it.effect("adds columns and replaces rows across runs", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const tap = datatap({ destination: duckdb({ instance }) });
      let run = 0;
      const plans = resource("plans", {
        write: "replace",
        load: () => {
          run += 1;

          return run === 1 ? [{ id: 1 }] : [{ id: 2, tier: "pro" }];
        },
      });

      yield* Effect.promise(() => tap.run(plans));
      yield* Effect.promise(() => tap.run(plans));

      expect(
        yield* Effect.promise(() => select(connection, "SELECT id, tier FROM plans")),
      ).toStrictEqual([{ id: "2", tier: "pro" }]);
    }),
  );

  it.effect("keeps incremental state in queryable JSON between runs", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const seen: Array<unknown> = [];
      const events = resource("events", {
        cursor: { field: "at" },
        load: ({ lastValue }) => {
          seen.push(lastValue);

          return [{ at: 1 }, { at: 2 }];
        },
      });

      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(events));
      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(events));

      expect(seen).toStrictEqual([undefined, 2]);
      expect(
        yield* Effect.promise(() => select(connection, 'SELECT "at" FROM events ORDER BY "at"')),
      ).toStrictEqual([{ at: "1" }, { at: "2" }]);
      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            "SELECT table_name, json_extract_string(state, '$.cursor.value') AS cursor, updated_at IS NOT NULL AS stamped FROM _datatap_state",
          ),
        ),
      ).toStrictEqual([{ table_name: "events", cursor: "2", stamped: true }]);
    }),
  );

  it.effect("rolls back the table and state when a resource fails", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const broken = resource("broken", {
        async *load() {
          yield { id: 1 };
          throw new Error("boom");
        },
      });

      yield* Effect.promise(() =>
        expect(datatap({ destination: duckdb({ instance }) }).run(broken)).rejects.toMatchObject({
          _tag: "RunError",
          cause: { _tag: "ExtractError" },
        }),
      );

      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            "SELECT table_name FROM information_schema.tables WHERE table_name <> '_datatap_state'",
          ),
        ),
      ).toStrictEqual([]);
    }),
  );
});

describe("duckdb destination with a file path", () => {
  it.effect("stores data in the file across runs and destinations", () =>
    Effect.gen(function* () {
      const { path, connection } = yield* fileDatabase;
      const rows = resource("rows", { load: () => [{ id: 1 }] });

      yield* Effect.promise(() => datatap({ destination: duckdb({ path }) }).run(rows));
      yield* Effect.promise(() => datatap({ destination: duckdb({ path }) }).run(rows));

      expect(yield* Effect.promise(() => select(connection, "SELECT id FROM rows"))).toStrictEqual([
        { id: "1" },
        { id: "1" },
      ]);
      expect(
        yield* Effect.promise(() => select(connection, "SELECT table_name FROM _datatap_state")),
      ).toStrictEqual([{ table_name: "rows" }]);
    }),
  );

  it.effect("lets another process open the file once the run resolves", () =>
    Effect.gen(function* () {
      const path = join(yield* temporaryDirectory, "freed.duckdb");

      yield* Effect.promise(() =>
        datatap({ destination: duckdb({ path }) }).run(
          resource("rows", { load: () => [{ id: 1 }] }),
        ),
      );

      expect(yield* selectInOtherProcess(path, "SELECT id FROM rows")).toStrictEqual([{ id: "1" }]);
    }),
  );
});
