import { datatap, memory, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { SqlReadError } from "@datatap/sql";
import { createServer } from "node:net";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { freshName, quoted, readbackPool, select } from "./readback.test-utils.ts";
import { mysqlSource } from "./source.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

const owned: Array<Pool> = [];

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterEach(async () => {
  await Promise.all(owned.splice(0).map((extra) => extra.end()));
});

afterAll(async () => {
  await admin.end();
});

const freshDatabase = async () => {
  const database = freshName("source");

  await admin.query(`CREATE DATABASE ${quoted(database)}`);
  await admin.query(`CREATE TABLE ${quoted(database)}.items (id BIGINT PRIMARY KEY)`);
  await admin.query(`INSERT INTO ${quoted(database)}.items VALUES (1), (2), (3), (4), (5), (6)`);

  return database;
};

const withUrl = (change: (url: URL) => void) => {
  const url = new URL(mysqlUrl);

  change(url);

  return url.toString();
};

const closedPort = () =>
  new Promise<string>((resolve, reject) => {
    const server = createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? String(address.port) : "";

      server.close(() => {
        resolve(port);
      });
    });
  });

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const loadError = async (resource: Resource) => {
  try {
    for await (const page of resource.load({
      lastValue: undefined,
      resumeFrom: undefined,
      signal: new AbortController().signal,
      setEstimatedTotal: () => {},
    })) {
      expect(page).toBeDefined();
    }
  } catch (error) {
    if (error instanceof SqlReadError) {
      return error;
    }

    throw error;
  }

  throw new Error("Expected the load to fail");
};

const countingPool = (connectionLimit: number) => {
  const created = createPool({ uri: mysqlUrl, connectionLimit });
  const opened = { connections: 0 };

  created.on("connection", () => {
    opened.connections += 1;
  });
  owned.push(created);

  return { pool: created, opened };
};

const asUser = (user: string, database: string) =>
  withUrl((url) => {
    url.username = user;
    url.password = "pw";
    url.pathname = `/${database}`;
  });

const withUser = async <A>(
  grants: (user: string) => ReadonlyArray<string>,
  work: (user: string) => Promise<A>,
) => {
  const user = `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

  await admin.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw'`);

  try {
    for (const grant of grants(user)) {
      await admin.query(grant);
    }

    return await work(user);
  } finally {
    await admin.query(`DROP USER '${user}'@'%'`);
  }
};

describe("mysql source failures", () => {
  it("rejects a wrong password as auth", async () => {
    const database = await freshDatabase();
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        mysqlSource({
          uri: withUrl((url) => {
            url.password = "not-the-password";
          }),
          database,
        }).table("items"),
      ),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
  });

  it("rejects a closed port as transient", async () => {
    const port = await closedPort();
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        mysqlSource({
          uri: withUrl((url) => {
            url.hostname = "127.0.0.1";
            url.port = port;
          }),
        }).table("items"),
      ),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
  });

  it("keeps the MySQL error as the cause of a missing table", async () => {
    const database = await freshDatabase();
    const error = await loadError(mysqlSource({ uri: mysqlUrl, database }).table("nope"));

    expect(error).toMatchObject({ source: "mysql", table: "nope", kind: "unknown" });
    expect(error.cause).toMatchObject({ code: "ER_NO_SUCH_TABLE" });
  });

  it("fails with a message that names the fix when it has no database to read", async () => {
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        mysqlSource({ uri: withUrl((url) => void (url.pathname = "")) }).table("items"),
      ),
    );

    expect(error.message).toContain("database option");
  });
});

describe("the reader connection", () => {
  it("is returned to the pool when a load ends", async () => {
    const database = await freshDatabase();
    const { pool, opened } = countingPool(2);

    await datatap({ destination: memory() }).run(
      mysqlSource({ pool, database }).table("items", { primaryKey: "id", pageSize: 2 }),
    );
    (await pool.getConnection()).release();

    expect(opened.connections).toBe(1);
  });

  it("is destroyed when a load fails", async () => {
    const database = await freshDatabase();
    const { pool, opened } = countingPool(2);

    await runErrorOf(
      datatap({ destination: memory() }).run(mysqlSource({ pool, database }).table("nope")),
    );
    (await pool.getConnection()).release();

    expect(opened.connections).toBe(2);
  });

  it("is released when the run's signal aborts mid-load", async () => {
    const database = await freshDatabase();
    const { pool } = countingPool(1);
    const controller = new AbortController();
    const inner = mysqlSource({ pool, database }).table("items", {
      primaryKey: "id",
      pageSize: 2,
    });
    const aborting: Resource = {
      ...inner,
      async *load(context) {
        for await (const page of inner.load(context)) {
          yield page;
          controller.abort();
        }
      },
    };
    const error = await runErrorOf(
      datatap({ destination: memory(), batchSize: 1 }).run(aborting, {
        signal: controller.signal,
      }),
    );

    expect(error.kind).toBe("cancelled");

    (await pool.getConnection()).release();
  });
});

describe("mysqlSource", () => {
  it("reads with a user that can only SELECT and creates nothing", async () => {
    const database = await freshDatabase();

    await withUser(
      (user) => [`GRANT SELECT ON ${quoted(database)}.items TO '${user}'@'%'`],
      async (user) => {
        const destination = memory();

        await datatap({ destination }).run(
          mysqlSource({ uri: asUser(user, database) }).table("items", { primaryKey: "id" }),
        );

        expect(destination.rows("items")).toHaveLength(6);
        expect(
          (
            await select(
              admin,
              "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?",
              [database],
            )
          ).map((row) => row["name"]),
        ).toStrictEqual(["items"]);
      },
    );
  });

  it("rejects a user without SELECT as auth with a hint that names SELECT", async () => {
    const database = await freshDatabase();

    await admin.query(`CREATE TABLE ${quoted(database)}.\`other\` (id BIGINT)`);

    await withUser(
      (user) => [`GRANT SELECT ON ${quoted(database)}.\`other\` TO '${user}'@'%'`],
      async (user) => {
        const error = await runErrorOf(
          datatap({ destination: memory() }).run(
            mysqlSource({ uri: asUser(user, database) }).table("items"),
          ),
        );

        expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
        expect(error.hint).toContain("SELECT");
      },
    );
  });

  it("reads from the database in the connection uri when no database option is given", async () => {
    const database = await freshDatabase();
    const destination = memory();

    await datatap({ destination }).run(
      mysqlSource({ uri: withUrl((url) => void (url.pathname = `/${database}`)) }).table("items", {
        primaryKey: "id",
      }),
    );

    expect(destination.rows("items").map((row) => row["id"])).toStrictEqual([1, 2, 3, 4, 5, 6]);
  });
});
