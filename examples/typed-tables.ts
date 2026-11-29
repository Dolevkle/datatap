import { createPipeline } from "datatap";
import type { Destination } from "datatap";
import { drizzleSchema, rowTypes } from "datatap/codegen";
import { postgres } from "datatap/postgres";
import { readPath, restApi } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repository = process.argv[2] ?? "voidzero-dev/setup-vp";
const sqlitePath = process.argv[3] ?? "typed-tables.db";
const databaseUrl = process.env["DATABASE_URL"];
const token = process.env["GITHUB_TOKEN"];
const outputDirectory = join(import.meta.dirname, "generated");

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
      write: "merge",
      primaryKey: "id",
      endpoint: { path: "issues", params: { state: "all", per_page: 100 } },
      incremental: { field: "updated_at", param: "since", start: "2020-01-01T00:00:00Z" },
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

const generate = async (label: string, destination: Destination) => {
  const pipeline = createPipeline({ name: `github-${repository}`, destination });
  const result = await pipeline.run(github);
  const schema = await pipeline.schema();

  const directory = join(outputDirectory, label);

  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "types.ts"), rowTypes(schema));
  await writeFile(join(directory, "drizzle.ts"), drizzleSchema(schema));

  console.log(
    `${label}: loaded ${result.resources[0]?.rowCount ?? 0} rows, described ${schema.tables.length} table(s) in examples/generated/${label}`,
  );
};

await generate("sqlite", sqlite({ path: sqlitePath }));

if (databaseUrl === undefined) {
  console.log("postgres: skipped, set DATABASE_URL to generate the Postgres files");
} else {
  await generate("postgres", postgres({ connectionString: databaseUrl, schema: "github" }));
}
