import { RunError, createPipeline } from "datatap";
import { readPath, restApi } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const token = process.env["GITHUB_TOKEN"];
const repository = process.argv[2] ?? "voidzero-dev/setup-vp";
const database = new DatabaseSync(process.argv[3] ?? "github.db");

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
        comments: issue["comments"],
        labels: issue["labels"],
        created_at: issue["created_at"],
        updated_at: issue["updated_at"],
        closed_at: issue["closed_at"],
      }),
    },
    {
      name: "comments",
      write: "merge",
      primaryKey: "id",
      parent: { resource: "issues", include: ["number"] },
      endpoint: { path: "issues/{number}/comments", params: { per_page: 100 } },
      incremental: { field: "updated_at", param: "since", start: "2020-01-01T00:00:00Z" },
      map: (comment) => ({
        id: comment["id"],
        author: readPath(comment, "user.login"),
        body: comment["body"],
        created_at: comment["created_at"],
        updated_at: comment["updated_at"],
      }),
    },
  ],
});

const pipeline = createPipeline({
  name: `github-${repository}`,
  destination: sqlite({ database }),
});

try {
  for (const attempt of ["first run", "second run"]) {
    const result = await pipeline.run(github);

    for (const load of result.resources) {
      console.log(`${attempt}: ${load.rowCount} rows into "${load.table}"`);
    }
  }
} catch (error) {
  if (!(error instanceof RunError)) {
    throw error;
  }

  console.error(`${error.kind} error: ${error.message}`);
  console.error(
    error.retryable ? "A later run may succeed." : (error.hint ?? "Retrying will not help."),
  );
  process.exitCode = 1;
}

console.table(
  database
    .prepare(
      "SELECT number, title, state, author, is_pull_request, updated_at FROM issues ORDER BY updated_at DESC LIMIT 5",
    )
    .all(),
);
console.table(
  database
    .prepare(
      "SELECT _issues_number AS issue, author, created_at FROM comments ORDER BY created_at DESC LIMIT 5",
    )
    .all(),
);
database.close();
