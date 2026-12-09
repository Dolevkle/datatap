import { RunError, datatap } from "datatap";
import { bearer, graphql } from "datatap/graphql";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const [owner = "voidzero-dev", name = "setup-vp"] = (process.argv[2] ?? "").split("/");
const database = new DatabaseSync(process.argv[3] ?? "graphql-github.db");

const Issue = z
  .object({
    id: z.string(),
    number: z.number(),
    title: z.string(),
    state: z.string(),
    author: z.object({ login: z.string() }).nullable(),
    labels: z.object({ nodes: z.array(z.object({ name: z.string() }).nullable()) }),
    comments: z.object({ totalCount: z.number() }),
    createdAt: z.string(),
    updatedAt: z.string(),
    closedAt: z.string().nullable(),
  })
  .transform(({ author, labels, comments, ...issue }) => ({
    ...issue,
    author: author?.login ?? null,
    labels: labels.nodes.flatMap((label) => (label === null ? [] : [label.name])),
    comments: comments.totalCount,
  }));

const github = graphql({
  url: "https://api.github.com/graphql",
  auth: bearer(process.env["GITHUB_TOKEN"]),
});

const issues = github.resource("issues", {
  query: `query ($owner: String!, $name: String!, $after: String, $since: DateTime) {
    repository(owner: $owner, name: $name) {
      issues(first: 100, after: $after, filterBy: { since: $since }) {
        nodes {
          id
          number
          title
          state
          author { login }
          labels(first: 20) { nodes { name } }
          comments { totalCount }
          createdAt
          updatedAt
          closedAt
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`,
  variables: { owner, name },
  dataPath: "repository.issues",
  schema: Issue,
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updatedAt", variable: "since", start: "2020-01-01T00:00:00Z" },
});

const tap = datatap({ destination: sqlite({ database }) });

try {
  for (const attempt of ["first run", "second run"]) {
    const result = await tap.run(issues);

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
      "SELECT number, title, state, author, comments, updated_at FROM issues ORDER BY updated_at DESC LIMIT 5",
    )
    .all(),
);
database.close();
