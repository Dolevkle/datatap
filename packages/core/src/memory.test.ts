import { describe, expect, it } from "vite-plus/test";

import { memory } from "./memory.ts";
import type { TableSchema } from "./schema/types.ts";

const table: TableSchema = {
  name: "rows",
  writeDisposition: "append",
  columns: [{ name: "id", type: "bigint", primaryKey: true }],
};

const openTransaction = async () => {
  const destination = memory();
  const connection = await destination.connect();

  return { destination, connection, transaction: await connection.begin() };
};

describe("memory destination", () => {
  it("allows one open transaction at a time and frees it on commit or rollback", async () => {
    const { connection, transaction } = await openTransaction();

    await expect(connection.begin()).rejects.toThrow("one open transaction at a time");
    await transaction.rollback();

    const second = await connection.begin();

    await second.commit(new AbortController().signal);
    await expect(connection.begin()).resolves.toBeDefined();
  });

  it("refuses to create a table twice", async () => {
    const { transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);

    await expect(transaction.applySchemaChanges([{ kind: "create-table", table }])).rejects.toThrow(
      'Table "rows" already exists.',
    );
  });

  it.each(["truncate", "insert", "upsert"] as const)(
    "refuses to %s a table that does not exist",
    async (operation) => {
      const { transaction } = await openTransaction();
      const attempt =
        operation === "truncate"
          ? transaction.truncate(table)
          : transaction[operation](table, [{ id: 1 }]);

      await expect(attempt).rejects.toThrow('Table "rows" does not exist.');
    },
  );

  it("refuses to read rows of a table that was never committed", async () => {
    const { destination, transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);

    expect(() => destination.rows("rows")).toThrow('Table "rows" does not exist.');
  });
});
