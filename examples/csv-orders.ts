import { datatap } from "datatap";
import { filesystemSource, localDirectory } from "datatap/filesystem";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const database = new DatabaseSync(process.argv[2] ?? "orders.db");

const orders = filesystemSource({
  storage: localDirectory(fileURLToPath(new URL("data", import.meta.url))),
}).files("orders", {
  prefix: "orders.csv",
  write: "merge",
  primaryKey: "order_id",
  csv: { numbers: ["total"] },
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
