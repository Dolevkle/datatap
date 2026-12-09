import { it } from "@effect/vitest";
import { Cause, Context, Effect, Exit, Layer, Predicate, Scope } from "effect";
import { createConnection, createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject } from "vite-plus/test";

import { MysqlClient } from "./connection.ts";

const mysqlUrl = inject("mysqlUrl");

let pool: Pool;

beforeAll(() => {
  pool = createPool({ uri: mysqlUrl, connectionLimit: 1 });
});

afterAll(async () => {
  await pool.end();
});

const opened = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(MysqlClient.layer({ pool }, undefined), scope);

  return { scope, client: Context.get(context, MysqlClient) };
});

const nextConnectionId = Effect.promise(async () => {
  const connection = await pool.getConnection();
  const { threadId } = connection;

  connection.release();

  return threadId;
});

const connectionIdOf = (client: Context.Service.Shape<typeof MysqlClient>) =>
  client.query("SELECT CONNECTION_ID() AS id").pipe(Effect.map((rows) => Number(rows[0]?.["id"])));

const onApp = (sql: string) =>
  Effect.promise(async () => {
    const connection = await pool.getConnection();

    try {
      const [rows] = await connection.query(sql);

      return rows;
    } finally {
      connection.release();
    }
  });

describe("the mysql client", () => {
  it.effect("is returned to the pool when its scope closes cleanly", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const destroyedBefore = yield* client.destroyed;
      const used = yield* connectionIdOf(client);

      yield* Scope.close(scope, Exit.void);

      expect([destroyedBefore, yield* nextConnectionId]).toStrictEqual([false, used]);
    }),
  );

  it.effect("is destroyed, not returned, when its scope closes on a failure", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const destroyedBefore = yield* client.destroyed;
      const used = yield* connectionIdOf(client);

      yield* Scope.close(scope, Exit.failCause(Cause.fail("boom")));

      expect(destroyedBefore).toBe(false);
      expect(yield* nextConnectionId).not.toBe(used);
    }),
  );

  it.effect("reports itself destroyed once destroy ran, and releasing again is harmless", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const used = yield* connectionIdOf(client);
      const before = yield* client.destroyed;

      yield* client.destroy;
      yield* client.destroy;

      const after = yield* client.destroyed;

      yield* Scope.close(scope, Exit.void);

      expect([before, after]).toStrictEqual([false, true]);
      expect(yield* nextConnectionId).not.toBe(used);
    }),
  );

  it.effect("does not destroy a connection it already returned to the pool", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const used = yield* connectionIdOf(client);

      yield* Scope.close(scope, Exit.void);
      yield* client.destroy;

      expect(yield* nextConnectionId).toBe(used);
    }),
  );

  it.effect("reports itself destroyed once the server has ended its connection", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const used = yield* connectionIdOf(client);
      const killer = yield* Effect.promise(() => createConnection({ uri: mysqlUrl }));

      yield* Effect.promise(() => killer.query(`KILL CONNECTION ${used}`));

      const becomesDestroyed: Effect.Effect<boolean> = Effect.flatMap(client.destroyed, (gone) =>
        gone
          ? Effect.succeed(true)
          : Effect.promise(() => killer.query("SELECT 1")).pipe(Effect.andThen(becomesDestroyed)),
      );
      const destroyed = yield* becomesDestroyed;

      yield* Effect.promise(() => killer.end());
      yield* Scope.close(scope, Exit.void);

      expect(destroyed).toBe(true);
    }),
  );

  it.effect(
    "sets the session to UTC, strict mode and InnoDB while it holds the connection, and gives back the session it found",
    () =>
      Effect.gen(function* () {
        const appSession =
          "SELECT @@session.time_zone AS zone, @@session.sql_mode AS mode, @@session.default_storage_engine AS engine, @@session.autocommit AS autocommit, @app AS app";
        yield* onApp(
          "SET time_zone = '+05:30', sql_mode = 'ANSI_QUOTES', default_storage_engine = 'MEMORY', autocommit = 0, @app = 7",
        );

        const before = yield* onApp(appSession);
        const { scope, client } = yield* opened;
        const [session] = yield* client.query(appSession);

        yield* Scope.close(scope, Exit.void);

        const after = yield* onApp(appSession);

        yield* onApp(
          "SET time_zone = DEFAULT, sql_mode = DEFAULT, default_storage_engine = DEFAULT, autocommit = DEFAULT, @app = NULL",
        );

        expect({ session, after }).toStrictEqual({
          session: {
            zone: "+00:00",
            mode: "STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION",
            engine: "InnoDB",
            autocommit: 1,
            app: 7,
          },
          after: before,
        });
      }),
  );

  it.effect("names the database it uses, from the option or the connection uri", () =>
    Effect.gen(function* () {
      const named = yield* Layer.build(MysqlClient.layer({ pool }, "chosen")).pipe(
        Effect.map((context) => Context.get(context, MysqlClient).database),
        Effect.scoped,
      );
      const fromUri = yield* Layer.build(MysqlClient.layer({ pool }, undefined)).pipe(
        Effect.map((context) => Context.get(context, MysqlClient).database),
        Effect.scoped,
      );

      expect([named, fromUri]).toStrictEqual(["chosen", new URL(mysqlUrl).pathname.slice(1)]);
    }),
  );

  it.effect("fails with a message that names the fix when no database is given anywhere", () =>
    Effect.gen(function* () {
      const bare = createPool({
        uri: Object.assign(new URL(mysqlUrl), { pathname: "" }).toString(),
        connectionLimit: 1,
      });
      const exit = yield* Layer.build(MysqlClient.layer({ pool: bare }, undefined)).pipe(
        Effect.scoped,
        Effect.exit,
      );

      yield* Effect.promise(() => bare.end());

      const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

      expect(Predicate.hasProperty(failure, "cause") ? String(failure.cause) : "built").toContain(
        "database option",
      );
    }),
  );
});
