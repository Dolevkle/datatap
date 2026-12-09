import { it } from "@effect/vitest";
import type { TableSchema } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import type { EffectConnection } from "@datatap/core/internal";
import { Effect, Layer } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject } from "vite-plus/test";

import { MysqlClient } from "./connection.ts";
import { holdsTableLock } from "./locks.test-utils.ts";
import { freshName, quoted, readbackPool, select } from "./readback.test-utils.ts";
import { mysqlConnection } from "./transaction.ts";

const mysqlUrl = inject("mysqlUrl");

let pool: Pool;
let admin: Pool;

beforeAll(() => {
  pool = createPool({ uri: mysqlUrl, connectionLimit: 1 });
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const events: TableSchema = {
  name: "events",
  writeDisposition: "append",
  columns: [{ name: "id", type: "bigint", primaryKey: false }],
};

const connected = <A, E>(
  database: string,
  work: (connection: EffectConnection) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const context = yield* Layer.buildWithScope(MysqlClient.layer({ pool }, database), scope);
    const connection = yield* Effect.provideContext(mysqlConnection, context);

    return yield* work(connection);
  }).pipe(Effect.scoped);

const holdsEventsLock = (database: string) =>
  Effect.promise(() => holdsTableLock(admin, database, "events"));

const tablesOf = (database: string) =>
  Effect.promise(async () =>
    (
      await select(
        admin,
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
        [database],
      )
    ).map((row) => String(row["name"])),
  );

describe("a mysql transaction", () => {
  it.effect("refuses to change or write a table before it has claimed one", () =>
    connected(freshName("unclaimed"), (connection) =>
      Effect.gen(function* () {
        const open = yield* connection.begin;
        const failures = yield* Effect.forEach(
          [
            open.applySchemaChanges([{ kind: "create-table", table: events }]),
            open.truncate(events),
            open.insert(events, [{ id: 1 }]),
            open.upsert(events, [{ id: 1 }]),
            open.writeState("events", "{}"),
          ],
          Effect.flip,
        );

        expect(failures.map((failure) => failure.cause)).toStrictEqual(
          failures.map(
            () => new Error("A MySQL transaction writes only after it claims its table."),
          ),
        );
      }),
    ),
  );

  it.effect("has nothing to commit or roll back before it claims, and can still claim after", () =>
    Effect.gen(function* () {
      const database = freshName("idle");

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          const open = yield* connection.begin;

          yield* open.commit;
          yield* open.rollback;
          yield* open.claim("events");

          expect(yield* holdsEventsLock(database)).toBe(true);

          yield* open.rollback;
        }),
      );
    }),
  );

  it.effect(
    "takes the lock of its table once however often it claims, and frees it on commit",
    () =>
      Effect.gen(function* () {
        const database = freshName("twice");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");
            yield* open.claim("events");
            yield* open.commit;

            expect(yield* holdsEventsLock(database)).toBe(false);
          }),
        );
      }),
  );

  it.effect("commits without a state to write, and leaves no state behind", () =>
    connected(freshName("stateless"), (connection) =>
      Effect.gen(function* () {
        const open = yield* connection.begin;

        yield* open.claim("events");
        yield* open.commit;

        expect(yield* connection.readState("events")).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "frees its lock and drops what it staged on rollback, and a commit after that does nothing",
    () =>
      Effect.gen(function* () {
        const database = freshName("rolled");

        yield* connected(database, (connection) =>
          Effect.gen(function* () {
            const open = yield* connection.begin;

            yield* open.claim("events");
            yield* open.applySchemaChanges([{ kind: "create-table", table: events }]);
            yield* open.insert(events, [{ id: 1 }]);
            yield* open.rollback;

            const holdsAfterRollback = yield* holdsEventsLock(database);

            yield* open.commit;

            expect({ holdsAfterRollback, tables: yield* tablesOf(database) }).toStrictEqual({
              holdsAfterRollback: false,
              tables: ["_datatap_state"],
            });
          }),
        );
      }),
  );

  it.effect("fails with the decoding problem when the stored state is not text", () =>
    Effect.gen(function* () {
      const database = freshName("json");

      yield* Effect.promise(async () => {
        await admin.query(`CREATE DATABASE ${quoted(database)}`);
        await admin.query(
          `CREATE TABLE ${quoted(database)}.\`_datatap_state\` (table_name VARCHAR(255) PRIMARY KEY, state JSON NOT NULL, updated_at DATETIME(6) NOT NULL)`,
        );
        await admin.query(
          `INSERT INTO ${quoted(database)}.\`_datatap_state\` VALUES ('events', '{}', NOW(6))`,
        );
      });

      yield* connected(database, (connection) =>
        Effect.gen(function* () {
          const open = yield* connection.begin;
          const failure = yield* Effect.flip(open.claim("events"));

          yield* open.rollback;

          expect(failure).toBeInstanceOf(DriverError);
          expect(String(failure.cause)).toContain("string");
        }),
      );
    }),
  );
});
