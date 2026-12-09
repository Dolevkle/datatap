import { datatap } from "datatap";
import { mysql } from "datatap/mysql";
import { bearer, rest } from "datatap/rest";
import { createPool } from "mysql2/promise";

const uri = process.env["DATABASE_URL"];
const repository = process.argv[2] ?? "voidzero-dev/setup-vp";

if (uri === undefined) {
  console.error(
    "Set DATABASE_URL to a MySQL connection string, for example mysql://user:password@localhost:3306.",
  );
  process.exit(1);
}

const pool = createPool({ uri });

const github = rest({
  baseUrl: `https://api.github.com/repos/${repository}`,
  headers: { "x-github-api-version": "2022-11-28" },
  auth: bearer(process.env["GITHUB_TOKEN"]),
  paginate: "link-header",
});

const issues = github.resource("issues", {
  params: { state: "all", per_page: 100 },
  filter: (issue) => issue["pull_request"] === undefined,
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updated_at", param: "since", start: "2020-01-01T00:00:00Z" },
});

const tap = datatap({ destination: mysql({ pool, database: "github" }) });
const result = await tap.run(issues);

console.log(`${result.resources[0]?.rowCount ?? 0} rows into "github.issues"`);

const [columns] = await pool.query(
  "SELECT column_name AS column_name, column_type AS data_type FROM information_schema.columns WHERE table_schema = 'github' AND table_name = 'issues' ORDER BY ordinal_position",
);
const [recent] = await pool.query(
  "SELECT number, title, state, user__login AS author, updated_at FROM github.issues ORDER BY updated_at DESC LIMIT 5",
);

console.table(columns);
console.table(recent);
await pool.end();
