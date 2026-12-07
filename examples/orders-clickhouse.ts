import { createClient } from "@clickhouse/client";
import { datatap, resource } from "datatap";
import { clickhouse } from "datatap/clickhouse";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = new URL("data/orders.csv", import.meta.url);
const url = process.argv[2] ?? process.env["CLICKHOUSE_URL"] ?? "http://localhost:8123/default";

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

const tap = datatap({ destination: clickhouse({ url }) });

for (const attempt of ["first run", "second run"]) {
  const result = await tap.run(orders);

  console.log(`${attempt}: ${result.resources[0]?.rowCount ?? 0} new or changed orders`);
}

const client = createClient({ url });
const summary = await client.query({
  query:
    "SELECT status, count() AS orders, round(sum(total), 2) AS revenue FROM orders FINAL GROUP BY status ORDER BY status",
  format: "JSONEachRow",
});

console.table(await summary.json());
await client.close();
