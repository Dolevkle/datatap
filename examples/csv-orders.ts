import { createPipeline, defineResource } from "@datatap/core";
import { sqlite } from "@datatap/sqlite";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const file = new URL("data/orders.csv", import.meta.url);
const database = new DatabaseSync(process.argv[2] ?? "orders.db");

const orders = defineResource({
  name: "orders",
  writeDisposition: "merge",
  primaryKey: "order_id",
  incremental: { cursor: "created_at" },
  async *load() {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    let header: ReadonlyArray<string> | undefined;

    for await (const line of lines) {
      const cells = line.split(",");

      if (header === undefined) {
        header = cells;
      } else if (line.trim() !== "") {
        const record = new Map(header.map((column, index) => [column, cells[index] ?? null]));

        yield { ...Object.fromEntries(record), total: Number(record.get("total")) };
      }
    }
  },
});

const pipeline = createPipeline({ name: "orders-csv", destination: sqlite({ database }) });

for (const attempt of ["first run", "second run"]) {
  const result = await pipeline.run(orders);

  console.log(`${attempt}: ${result.resources[0]?.rowCount ?? 0} new or changed orders`);
}

console.table(
  database
    .prepare(
      "SELECT status, COUNT(*) AS orders, ROUND(SUM(total), 2) AS revenue FROM orders GROUP BY status",
    )
    .all(),
);
database.close();
