import { createPipeline } from "@datatap/core";
import { postgres } from "@datatap/postgres";
import { readPath, restApi } from "@datatap/rest";
import { Pool } from "pg";

const connectionString = process.env["DATABASE_URL"];
const repository = process.argv[2] ?? "voidzero-dev/setup-vp";
const token = process.env["GITHUB_TOKEN"];

if (connectionString === undefined) {
  console.error(
    "Set DATABASE_URL to a Postgres connection string, for example from Supabase or Neon.",
  );
  process.exit(1);
}

const pool = new Pool({ connectionString });

const github = restApi({
  name: "github",
  client: {
    baseUrl: `https://api.github.com/repos/${repository}`,
    headers: { "x-github-api-version": "2022-11-28" },
    auth: token === undefined ? undefined : { type: "bearer", token },
    paginator: { type: "link-header" },
  },
  resources: [
    {
      name: "issues",
      writeDisposition: "merge",
      primaryKey: "id",
      endpoint: { path: "issues", params: { state: "all", per_page: 100 } },
      incremental: { cursor: "updated_at", param: "since", initialValue: "2020-01-01T00:00:00Z" },
      map: (issue) => ({
        id: issue["id"],
        number: issue["number"],
        title: issue["title"],
        state: issue["state"],
        author: readPath(issue, "user.login"),
        is_pull_request: issue["pull_request"] !== undefined,
        labels: issue["labels"],
        created_at: issue["created_at"],
        updated_at: issue["updated_at"],
        closed_at: issue["closed_at"],
      }),
    },
  ],
});

const pipeline = createPipeline({
  name: `github-${repository}`,
  destination: postgres({ pool, schema: "github" }),
});

for (const attempt of ["first run", "second run"]) {
  const result = await pipeline.run(github);

  console.log(`${attempt}: ${result.resources[0]?.rowCount ?? 0} rows into "github.issues"`);
}

const columns = await pool.query(
  "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'github' AND table_name = 'issues' ORDER BY ordinal_position",
);
const recent = await pool.query(
  "SELECT number, title, state, author, updated_at FROM github.issues ORDER BY updated_at DESC LIMIT 5",
);

console.table(columns.rows);
console.table(recent.rows);
await pool.end();
