import { AdversarialText } from "@datatap/testing/generators";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import { clickhouse } from "./clickhouse.ts";
import { signal, tableOf } from "./transactions.test-utils.ts";

const States = Schema.Array(AdversarialText).check(Schema.isMinLength(1), Schema.isMaxLength(4));

describe("the state a ClickHouse transaction commits", () => {
  const database = useDatabase();

  it.effect.prop(
    "reads back verbatim whatever characters it holds, and only the newest marker stays",
    [States],
    ([states]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("state"), "append");
        const connection = await destination().connect();

        for (const state of states) {
          const transaction = await connection.begin();

          await transaction.claim(table.name, signal);
          await transaction.writeState(table.name, state);
          await transaction.commit(signal);

          expect(await connection.readState(table.name, signal)).toBe(state);
        }

        const next = await connection.begin();

        await next.claim(table.name, signal);
        await next.rollback();
        await connection.close();

        expect((await tableNames(client)).filter((name) => name.includes(table.name))).toHaveLength(
          1,
        );
      }),
    { arbitrary: { runs: 10 } },
  );

  it.effect("reads back a state of hundreds of kilobytes", () =>
    Effect.promise(async () => {
      const { destination } = database();
      const table = tableOf(freshName("large"), "append");
      const state = JSON.stringify({ columns: "quote'\"\\\n".repeat(60_000) });
      const connection = await destination().connect();
      const transaction = await connection.begin();

      await transaction.claim(table.name, signal);
      await transaction.writeState(table.name, state);
      await transaction.commit(signal);

      expect(await connection.readState(table.name, signal)).toBe(state);
      await connection.close();
    }),
  );

  it.effect("keeps a client the caller passes open after the destination's connection closes", () =>
    Effect.promise(async () => {
      const { client } = database();
      const connection = await clickhouse({ client }).connect();

      await connection.close();

      expect(await client.ping()).toMatchObject({ success: true });
    }),
  );

  it.effect("rejects a second claim, and a write before a claim, in one transaction", () =>
    Effect.promise(async () => {
      const { destination } = database();
      const table = tableOf(freshName("misuse"), "append");
      const connection = await destination().connect();
      const early = await connection.begin();

      await expect(early.insert(table, [])).rejects.toThrow("claim");
      await early.claim(table.name, signal);
      await expect(early.claim(table.name, signal)).rejects.toThrow("once");
      await early.rollback();
      await connection.close();
    }),
  );
});
