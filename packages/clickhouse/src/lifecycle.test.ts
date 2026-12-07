import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  freshName,
  intercepting,
  select,
  tableNames,
  useDatabase,
} from "./clickhouse.test-utils.ts";
import { clickhouse } from "./clickhouse.ts";
import { commitRound, readItems, signal, stageWrites, tableOf } from "./transactions.test-utils.ts";

const items = [[{ id: 1, v: "a" }], [{ id: 2, v: "b" }]];

describe("a ClickHouse transaction's lifecycle", () => {
  const database = useDatabase();

  it.effect(
    "claims a table whose last commit is applied without issuing a statement, and leaves a run in flight alone",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("settled"), "append");
        const issued: Array<string> = [];

        await commitRound(destination(), table, false, items, "seed");

        const running = await destination().connect();
        const inFlight = await stageWrites(running, table, true, items, "running");
        const connection = await clickhouse({
          client: intercepting(client, (query, run) => {
            issued.push(query);

            return run();
          }),
        }).connect();
        const transaction = await connection.begin();

        expect(await transaction.claim(table.name, signal)).toBe("seed");
        await transaction.rollback();
        await connection.close();

        expect(issued).toStrictEqual([]);

        await inFlight.transaction.commit(signal);
        await running.close();

        expect(await readItems(client, table)).toHaveLength(4);
      }),
  );

  it.effect("ignores a second commit, a commit before a claim and a rollback after a commit", () =>
    Effect.promise(async () => {
      const { client, destination } = database();
      const table = tableOf(freshName("again"), "append");
      const connection = await destination().connect();
      const idle = await connection.begin();

      await idle.commit(signal);

      const staged = await stageWrites(connection, table, false, items, "once");

      await staged.transaction.commit(signal);
      await staged.transaction.commit(signal);
      await staged.transaction.rollback();
      await connection.close();

      expect(await readItems(client, table)).toStrictEqual([
        { id: 1, v: "a" },
        { id: 2, v: "b" },
      ]);
      expect(
        (await tableNames(client)).filter((name) => name.includes(table.name)).toSorted(),
      ).toStrictEqual([`_datatap_state__${table.name}__v1`, table.name]);
    }),
  );

  it.effect("discards what a transaction wrote when it commits without a state", () =>
    Effect.promise(async () => {
      const { client, destination } = database();
      const table = tableOf(freshName("stateless"), "append");
      const connection = await destination().connect();
      const transaction = await connection.begin();

      await transaction.claim(table.name, signal);
      await transaction.applySchemaChanges([{ kind: "create-table", table }]);
      await transaction.insert(table, items[0] ?? []);
      await transaction.commit(signal);

      expect(await connection.readState(table.name, signal)).toBeUndefined();
      expect((await tableNames(client)).filter((name) => name.includes(table.name))).toStrictEqual(
        [],
      );
      await connection.close();
    }),
  );

  it.effect("rejects a state marker it cannot read, whichever call reads it", () =>
    Effect.promise(async () => {
      const { client, destination } = database();
      const name = freshName("garbled");
      const connection = await destination().connect();
      const transaction = await connection.begin();

      await client.command({
        query: `CREATE TABLE \`_datatap_state__${name}__v1\` (marker UInt8) ENGINE = MergeTree ORDER BY tuple() COMMENT 'not json'`,
      });

      await expect(connection.readState(name, signal)).rejects.toMatchObject({
        name: "SchemaError",
      });
      await expect(transaction.claim(name, signal)).rejects.toMatchObject({ name: "SchemaError" });
      await connection.close();
    }),
  );

  it.effect("keeps the state of one table apart from tables whose names extend it", () =>
    Effect.promise(async () => {
      const { client, destination } = database();
      const name = freshName("outer");
      const longer = tableOf(`${name}__v1`, "append");
      const connection = await destination().connect();

      await commitRound(destination(), longer, false, items, "longer");
      await client.command({
        query: `CREATE TABLE \`_datatap_stage__${name}__v1\` (x UInt8) ENGINE = MergeTree ORDER BY tuple()`,
      });

      const transaction = await connection.begin();

      expect(await connection.readState(name, signal)).toBeUndefined();
      expect(await transaction.claim(name, signal)).toBeUndefined();
      await transaction.rollback();

      expect(await connection.readState(longer.name, signal)).toBe("longer");
      expect((await select(client, `SELECT count() AS n FROM \`${longer.name}\``))[0]?.["n"]).toBe(
        "2",
      );
      expect(await tableNames(client)).toContain(`_datatap_stage__${name}__v1`);
      await connection.close();
    }),
  );
});
