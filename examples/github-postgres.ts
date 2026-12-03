import { datatap } from "datatap";
import { postgres } from "datatap/postgres";
import { bearer, rest } from "datatap/rest";
import { Pool } from "pg";

const connectionString = process.env["DATABASE_URL"];
const repository = process.argv[2] ?? "voidzero-dev/setup-vp";

if (connectionString === undefined) {
  console.error(
    "Set DATABASE_URL to a Postgres connection string, for example from Supabase or Neon.",
  );
  process.exit(1);
}

const pool = new Pool({ connectionString });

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

const tap = datatap({ destination: postgres({ pool, schema: "github" }) });
const result = await tap.run(issues);

console.log(`${result.resources[0]?.rowCount ?? 0} rows into "github.issues"`);

const columns = await pool.query(
  "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'github' AND table_name = 'issues' ORDER BY ordinal_position",
);
const recent = await pool.query(
  "SELECT number, title, state, user__login AS author, updated_at FROM github.issues ORDER BY updated_at DESC LIMIT 5",
);

console.table(columns.rows);
console.table(recent.rows);
await pool.end();
