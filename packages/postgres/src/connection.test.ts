import { it } from "@effect/vitest";
import { Cause, Context, Effect, Exit, Layer, Scope } from "effect";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject } from "vite-plus/test";

import { PostgresClient } from "./connection.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl, max: 1 });
});

afterAll(async () => {
  await pool.end();
});

const opened = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(PostgresClient.layer({ pool }), scope);

  return { scope, client: Context.get(context, PostgresClient) };
});

describe("the postgres client", () => {
  it.effect("is returned to the pool when its scope closes cleanly", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const destroyedBefore = yield* client.destroyed;

      yield* Scope.close(scope, Exit.void);

      expect([destroyedBefore, pool.idleCount, pool.totalCount]).toStrictEqual([false, 1, 1]);
    }),
  );

  it.effect("is destroyed, not returned, when its scope closes on a failure", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const destroyedBefore = yield* client.destroyed;

      yield* Scope.close(scope, Exit.failCause(Cause.fail("boom")));

      expect([destroyedBefore, pool.totalCount]).toStrictEqual([false, 0]);
    }),
  );

  it.effect("reports itself destroyed once destroy ran, and releasing again is harmless", () =>
    Effect.gen(function* () {
      const { scope, client } = yield* opened;
      const before = yield* client.destroyed;

      yield* client.destroy;
      yield* client.destroy;

      const after = yield* client.destroyed;

      yield* Scope.close(scope, Exit.void);

      expect([before, after, pool.totalCount]).toStrictEqual([false, true, 0]);
    }),
  );
});
