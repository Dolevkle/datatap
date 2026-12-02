import { createPipeline, defineResource, RunError } from "@datatap/core";
import type { Destination, LoadResult } from "@datatap/core";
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

const freshSchema = () => `cancel_${crypto.randomUUID().replaceAll("-", "")}`;

const outcomeOf = (run: Promise<LoadResult>) =>
  run.then(
    (result) => ({ kind: "resolved", resources: result.resources }),
    (error: unknown) => {
      if (error instanceof RunError) {
        return { kind: error.kind, resources: error.resources };
      }

      throw error;
    },
  );

const announcingCommit = (inner: Destination, committing: () => void): Destination => ({
  ...inner,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          commit: (signal) => {
            const committed = transaction.commit(signal);

            committing();

            return committed;
          },
        };
      },
    };
  },
});

const delayCommitsUntilUnlocked = async (schema: string) => {
  await pool.query(
    `CREATE FUNCTION "${schema}".wait_for_unlock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('${schema}')); RETURN NULL; END $$`,
  );
  await pool.query(
    `CREATE CONSTRAINT TRIGGER wait_for_unlock AFTER INSERT ON "${schema}".events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${schema}".wait_for_unlock()`,
  );

  const holder = await pool.connect();

  await holder.query("SELECT pg_advisory_lock(hashtext($1))", [schema]);

  return async () => {
    await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [schema]);
    holder.release();
  };
};

describe("cancelling a run while Postgres commits", () => {
  it("reports the resource whose COMMIT completed as loaded, with the rows and cursor it stored", async () => {
    const schema = freshSchema();
    const destination = postgres({ connectionString: databaseUrl, schema });
    let nextId = 1;
    const events = defineResource({
      name: "events",
      incremental: { field: "id" },
      load: () => [{ id: nextId++ }],
    });
    const later = defineResource({ name: "later", load: () => [{ id: 1 }] });

    await createPipeline({ name: "shop", destination }).run(events);

    const unlock = await delayCommitsUntilUnlocked(schema);
    const cancel = new AbortController();
    const committing = Promise.withResolvers<void>();
    const run = createPipeline({
      name: "shop",
      destination: announcingCommit(destination, committing.resolve),
    }).run([events, later], { signal: cancel.signal });

    await committing.promise;
    cancel.abort();
    await unlock();

    const outcome = await outcomeOf(run);
    const stored = await pool.query<{ readonly id: string }>(
      `SELECT id::text AS id FROM "${schema}".events ORDER BY id`,
    );
    const state = await pool.query<{ readonly cursor: string; readonly later: boolean }>(
      `SELECT state #>> '{resources,events,incremental,lastValue}' AS cursor, jsonb_exists(state -> 'resources', 'later') AS later FROM "${schema}"._datatap_state`,
    );

    expect({
      kind: outcome.kind,
      resources: outcome.resources.map((resource) => [
        resource.resource,
        resource.status,
        resource.status === "loaded" ? resource.rowCount : undefined,
      ]),
      stored: stored.rows.map(({ id }) => id),
      state: state.rows,
    }).toStrictEqual({
      kind: "cancelled",
      resources: [
        ["events", "loaded", 1],
        ["later", "skipped", undefined],
      ],
      stored: ["1", "2"],
      state: [{ cursor: "2", later: false }],
    });
  });
});
