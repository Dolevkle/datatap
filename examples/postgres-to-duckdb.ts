import { DuckDBInstance } from "@duckdb/node-api";
import { datatap } from "datatap";
import { duckdb } from "datatap/duckdb";
import { postgresSource } from "datatap/postgres";
import { Pool } from "pg";

const connectionString = process.env["DATABASE_URL"];
const path = process.argv[2] ?? "analytics.duckdb";

if (connectionString === undefined) {
  console.error(
    "Set DATABASE_URL to a Postgres connection string, for example from Supabase or Neon.",
  );
  process.exit(1);
}

const pool = new Pool({ connectionString });

await pool.query("CREATE SCHEMA IF NOT EXISTS shop");
await pool.query(
  "CREATE TABLE IF NOT EXISTS shop.orders (id BIGINT PRIMARY KEY, customer TEXT NOT NULL, total NUMERIC(12, 2) NOT NULL, updated_at TIMESTAMPTZ NOT NULL)",
);
await pool.query(
  "INSERT INTO shop.orders SELECT n, 'customer-' || n % 40, n * 1.5, TIMESTAMPTZ '2026-01-01' + n * INTERVAL '1 minute' FROM generate_series(1, 2500) AS n ON CONFLICT (id) DO NOTHING",
);

const orders = postgresSource({ pool, schema: "shop" }).table("orders", {
  primaryKey: "id",
  cursor: { field: "updated_at" },
  write: "merge",
  pageSize: 500,
});
const tap = datatap({ destination: duckdb({ path }) });

const first = await tap.run(orders);

console.log(`Loaded ${first.resources[0]?.rowCount ?? 0} orders from shop.orders into ${path}`);

await pool.query("UPDATE shop.orders SET total = 99.5, updated_at = now() WHERE id = 7");

const second = await tap.run(orders);

console.log(`After one changed order, loaded ${second.resources[0]?.rowCount ?? 0}`);
await pool.end();

const instance = await DuckDBInstance.fromCache(path);
const connection = await instance.connect();

console.table(
  (
    await connection.runAndReadAll(
      "SELECT count(*) AS orders, max(updated_at) AS newest, round(sum(total), 2) AS revenue FROM orders",
    )
  ).getRowObjectsJson(),
);
connection.closeSync();
