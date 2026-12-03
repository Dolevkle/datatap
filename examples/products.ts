import { datatap } from "datatap";
import { rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const database = new DatabaseSync(process.argv[2] ?? "products.db");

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

const result = await datatap({ destination: sqlite({ database }) }).run(products);
const load = result.resources[0];

console.log(`Loaded ${load?.rowCount ?? 0} products`);
console.log(
  "Columns created:",
  database
    .prepare("SELECT name FROM pragma_table_info('products')")
    .all()
    .map((column) => column["name"])
    .join(", "),
);
console.table(
  database
    .prepare(
      "SELECT id, title, price, rating, dimensions__width, meta__barcode, tags FROM products LIMIT 5",
    )
    .all(),
);
database.close();
