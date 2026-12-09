import { datatap, resource } from "datatap";
import { entry, redis } from "datatap/redis";
import { sqlite, sqliteSource } from "datatap/sqlite";
import { createClient } from "redis";

const path = process.argv[2] ?? "shop.db";

const customers = entry({ key: (row) => ["customer", row["id"]], ttlMs: 60 * 60 * 1000 });
const orders = entry({ key: (row) => ["customer", row["customer_id"], "order", row["id"]] });

const client = await createClient({
  url: process.env["REDIS_URL"] ?? "redis://localhost:6379",
}).connect();
const cache = redis({ client, keyPrefix: "shop", entries: { customers, orders } });

const saved = await datatap({ destination: sqlite({ path }) }).run([
  resource("customers", {
    write: "merge",
    primaryKey: "id",
    load: () => [
      { id: 1, name: "Ada", plan: "pro" },
      { id: 2, name: "Grace", plan: "free" },
    ],
  }),
  resource("orders", {
    write: "merge",
    primaryKey: "id",
    load: () => [
      { id: 10, customer_id: 1, total: 42.5 },
      { id: 11, customer_id: 1, total: 8 },
      { id: 12, customer_id: 2, total: 19.99 },
    ],
  }),
]);

console.log(
  `Saved ${saved.resources.map((loaded) => loaded.rowCount).join(" + ")} rows to ${path}`,
);

const shop = sqliteSource({ path });
const cached = await datatap({ destination: cache }).run([
  shop.table("customers", { primaryKey: "id", write: "merge" }),
  shop.table("orders", { primaryKey: "id", write: "replace" }),
]);

console.log(
  `Cached ${cached.resources.map((loaded) => loaded.rowCount).join(" + ")} rows in Redis`,
);
console.log(cache.keyOf(orders, { customer_id: 1, id: 10 }));
console.table([
  await cache.get(customers, { id: 1 }),
  await cache.get(orders, { customer_id: 1, id: 10 }),
  await cache.get(orders, { customer_id: 2, id: 99 }),
]);

await client.close();
