import { datatap, resource, RunError } from "@datatap/core";
import type { Destination, LoadResult } from "@datatap/core";
import { createConnection } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool, select } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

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

const delayCommitsUntilUnlocked = async (database: string) => {
  const holder = await createConnection({ uri: mysqlUrl });

  await holder.query(`LOCK TABLES ${quoted(database)}.events WRITE`);

  return async () => {
    await holder.query("UNLOCK TABLES");
    await holder.end();
  };
};

describe("cancelling a run while MySQL commits", () => {
  it("reports the resource whose COMMIT completed as loaded, with the rows and cursor it stored", async () => {
    const database = freshName("cancel");
    const destination = mysql({ uri: mysqlUrl, database });
    let nextId = 1;
    const events = resource("events", {
      cursor: { field: "id" },
      load: () => [{ id: nextId++ }],
    });
    const later = resource("later", { load: () => [{ id: 1 }] });

    await datatap({ destination }).run(events);

    const unlock = await delayCommitsUntilUnlocked(database);
    const cancel = new AbortController();
    const committing = Promise.withResolvers<void>();
    const run = outcomeOf(
      datatap({ destination: announcingCommit(destination, committing.resolve) }).run(
        [events, later],
        { signal: cancel.signal },
      ),
    );

    await committing.promise;
    cancel.abort();
    await unlock();

    const outcome = await run;
    const stored = await select(admin, `SELECT id FROM ${quoted(database)}.events ORDER BY id`);
    const state = await select(
      admin,
      `SELECT table_name AS name, JSON_UNQUOTE(JSON_EXTRACT(state, '$.cursor.value')) AS \`cursor\` FROM ${quoted(database)}.\`_datatap_state\` ORDER BY table_name`,
    );

    expect({
      kind: outcome.kind,
      resources: outcome.resources.map((resource) => [
        resource.resource,
        resource.status,
        resource.status === "loaded" ? resource.rowCount : undefined,
      ]),
      stored: stored.map((row) => String(row["id"])),
      state: state.map((row) => ({ name: row["name"], cursor: row["cursor"] })),
    }).toStrictEqual({
      kind: "cancelled",
      resources: [
        ["events", "loaded", 1],
        ["later", "skipped", undefined],
      ],
      stored: ["1", "2"],
      state: [{ name: "events", cursor: "2" }],
    });
  });
});
