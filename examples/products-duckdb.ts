import { DuckDBInstance } from "@duckdb/node-api";
import { datatap } from "datatap";
import { duckdb } from "datatap/duckdb";
import { rest } from "datatap/rest";

const path = process.argv[2] ?? "products.duckdb";

const dummyjson = rest({
  baseUrl: "https://dummyjson.com",
  paginate: {
    type: "offset",
    limit: 50,
    offsetParam: "skip",
    limitParam: "limit",
    totalPath: "total",
  },
});
const products = dummyjson.resource("products", { write: "replace" });

const result = await datatap({ destination: duckdb({ path }) }).run(products);

console.log(`Loaded ${result.resources[0]?.rowCount ?? 0} products into ${path}`);

const instance = await DuckDBInstance.fromCache(path);
const connection = await instance.connect();

const rows = async (sql: string) => (await connection.runAndReadAll(sql)).getRowObjectsJson();

console.table(
  await rows(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'products' ORDER BY ordinal_position LIMIT 8",
  ),
);
console.table(
  await rows(
    "SELECT category, count(*) AS products, round(avg(price), 2) AS average_price, round(avg(rating), 2) AS average_rating FROM products GROUP BY category ORDER BY products DESC, category LIMIT 5",
  ),
);
console.table(
  await rows(
    "SELECT title, json_array_length(tags) AS tags, dimensions__width AS width FROM products ORDER BY id LIMIT 5",
  ),
);
console.table(
  await rows(
    "SELECT table_name, json_extract_string(state, '$.version') AS version, updated_at FROM _datatap_state",
  ),
);
connection.closeSync();
