import { datatap, resource } from "datatap";
import { sqlite } from "datatap/sqlite";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const file = new URL("data/orders.csv", import.meta.url);
const database = new DatabaseSync(process.argv[2] ?? "orders.db");

const orders = resource("orders", {
  write: "merge",
  primaryKey: "order_id",
  cursor: { field: "created_at" },
  async *load() {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    let header: ReadonlyArray<string> | undefined;

    for await (const line of lines) {
      const cells = line.split(",");

      if (header === undefined) {
        header = cells;
      } else if (line.trim() !== "") {
        const record = new Map<string, string | number | null>(
          header.map((column, index) => [column, cells[index] ?? null]),
        );

        record.set("total", Number(record.get("total")));

        yield Object.fromEntries(record);
      }
    }
  },
});

const tap = datatap({ destination: sqlite({ database }) });

for (const attempt of ["first run", "second run"]) {
  const result = await tap.run(orders);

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
