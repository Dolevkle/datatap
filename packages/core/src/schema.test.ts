import { describe, expect, it } from "vite-plus/test";

import type { DatabaseSchema } from "./database-schema.ts";
import { DestinationError } from "./errors.ts";
import { memory } from "./memory.ts";
import { createPipeline } from "./pipeline.ts";
import { defineResource } from "./resource.ts";
import type { TableSchema } from "./schema/types.ts";

const describeTables = (tables: ReadonlyArray<TableSchema>): DatabaseSchema => ({
  dialect: "sqlite",
  namespace: undefined,
  tables: tables.map((table) => ({
    name: table.name,
    columns: table.columns.map((column) => ({
      ...column,
      sqlType: column.type,
      driverType: "unknown",
    })),
  })),
});

const describing = () => ({ ...memory(), describe: describeTables });

describe("pipeline.schema", () => {
  it("describes no tables before any run", async () => {
    const pipeline = createPipeline({ name: "empty", destination: describing() });

    await expect(pipeline.schema()).resolves.toStrictEqual({
      dialect: "sqlite",
      namespace: undefined,
      tables: [],
    });
  });

  it("describes committed tables in name order", async () => {
    const pipeline = createPipeline({ name: "shop", destination: describing() });
    const orders = defineResource({ name: "orders", load: () => [{ id: 1 }] });
    const customers = defineResource({ name: "customers", load: () => [{ id: 1, name: "Ada" }] });

    await pipeline.run([orders, customers]);

    const schema = await pipeline.schema();

    expect(schema.tables.map(({ name }) => name)).toStrictEqual(["customers", "orders"]);
    expect(schema.tables[0]?.columns.map(({ name, type }) => [name, type])).toStrictEqual([
      ["_datatap_load_id", "text"],
      ["id", "bigint"],
      ["name", "text"],
    ]);
  });

  it("rejects when the destination cannot describe its schema", async () => {
    const pipeline = createPipeline({ name: "plain", destination: memory() });

    await expect(pipeline.schema()).rejects.toBeInstanceOf(DestinationError);
    await expect(pipeline.schema()).rejects.toMatchObject({
      message: "The memory destination cannot describe its schema.",
    });
  });
});
