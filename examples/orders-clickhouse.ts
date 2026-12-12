import { createClient } from "@clickhouse/client";
import { datatap } from "datatap";
import { clickhouse } from "datatap/clickhouse";
import { filesystemSource, localDirectory } from "datatap/filesystem";
import { fileURLToPath } from "node:url";

const url = process.argv[2] ?? process.env["CLICKHOUSE_URL"] ?? "http://localhost:8123/default";

const orders = filesystemSource({
  storage: localDirectory(fileURLToPath(new URL("data", import.meta.url))),
}).files("orders", {
  prefix: "orders.parquet",
  write: "merge",
  primaryKey: "order_id",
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
