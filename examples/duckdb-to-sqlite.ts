import { DuckDBInstance } from "@duckdb/node-api";
import { datatap } from "datatap";
import { duckdbSource } from "datatap/duckdb";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const sourcePath = process.argv[2] ?? "analytics.duckdb";
const path = process.argv[3] ?? "app.db";

const instance = await DuckDBInstance.fromCache(sourcePath);
const analytics = await instance.connect();

await analytics.run(
  "CREATE TABLE IF NOT EXISTS daily_revenue (day DATE PRIMARY KEY, orders INTEGER NOT NULL, revenue DECIMAL(12, 2) NOT NULL)",
);
await analytics.run(
  "INSERT OR REPLACE INTO daily_revenue SELECT DATE '2026-01-01' + CAST(n AS INTEGER), 20 + n % 7, (20 + n % 7) * 19.5 FROM range(90) AS days(n)",
);
analytics.closeSync();

const revenue = duckdbSource({ path: sourcePath }).table("daily_revenue", {
  primaryKey: "day",
  cursor: { field: "day" },
  write: "merge",
  pageSize: 30,
});
const result = await datatap({ destination: sqlite({ path }) }).run(revenue);

console.log(`Loaded ${result.resources[0]?.rowCount ?? 0} days from ${sourcePath} into ${path}`);

const app = new DatabaseSync(path);

console.table(
  app
    .prepare(
      "SELECT count(*) AS days, min(day) AS first, max(day) AS last, round(sum(revenue), 2) AS revenue FROM daily_revenue",
    )
    .all(),
);
app.close();
