import { datatap, resource } from "@datatap/core";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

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

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Load = Schema.Struct({
  write: Schema.Literals(["append", "replace"]),
  created: Schema.Literals(["by hand, with a primary key", "by datatap"]),
  records: intBetween(1, 6),
  batchSize: intBetween(1, 3),
});

describe("a MySQL server that requires every table to have a primary key", () => {
  it.effect.prop(
    "loads append and replace into a table with a primary key, and names the setting when datatap would create one without",
    [Load],
    ([load]) =>
      Effect.promise(async () => {
        const database = freshName("requirepk");
        const strict = createPool({ uri: mysqlUrl, connectionLimit: 1 });

        strict.on("connection", (connection) => {
          void connection.query("SET SESSION sql_require_primary_key = ON");
        });
        await admin.query(`CREATE DATABASE ${quoted(database)}`);

        try {
          if (load.created === "by hand, with a primary key") {
            await admin.query(
              `CREATE TABLE ${quoted(database)}.items (id BIGINT PRIMARY KEY, note LONGTEXT CHARACTER SET utf8mb4)`,
            );
          }

          const outcome = await datatap({
            destination: mysql({ pool: strict, database }),
            batchSize: load.batchSize,
          })
            .run(
              resource("items", {
                write: load.write,
                load: () =>
                  Array.from({ length: load.records }, (_, id) => ({ id, note: `n${String(id)}` })),
              }),
            )
            .then(
              () => "loaded",
              (error: unknown) => String(Object(error).hint),
            );
          const [count] = await select(
            admin,
            `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = 'items'`,
            [database],
          );
          const stored =
            Number(count?.["n"]) === 0
              ? []
              : await select(admin, `SELECT id FROM ${quoted(database)}.items ORDER BY id`);

          expect({ outcome, ids: stored.map((row) => Number(row["id"])) }).toStrictEqual(
            load.created === "by datatap"
              ? { outcome: expect.stringContaining("sql_require_primary_key"), ids: [] }
              : {
                  outcome: "loaded",
                  ids: Array.from({ length: load.records }, (_, id) => id),
                },
          );
        } finally {
          await strict.end();
          await admin.query(`DROP DATABASE ${quoted(database)}`);
        }
      }),
    { arbitrary: { runs: 12 } },
  );
});
