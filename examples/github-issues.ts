import { RunError, datatap } from "datatap";
import { bearer, rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const repository = process.argv[2] ?? "voidzero-dev/setup-vp";
const database = new DatabaseSync(process.argv[3] ?? "github.db");

const User = z.object({ login: z.string() }).nullable();

const Issue = z
  .object({
    id: z.number(),
    number: z.number(),
    title: z.string(),
    state: z.string(),
    user: User,
    pull_request: z.object({}).optional(),
    labels: z.array(z.object({ name: z.string() })),
    comments: z.number(),
    created_at: z.string(),
    updated_at: z.string(),
    closed_at: z.string().nullable(),
  })
  .transform(({ user, pull_request, labels, ...issue }) => ({
    ...issue,
    author: user?.login ?? null,
    is_pull_request: pull_request !== undefined,
    labels: labels.map((label) => label.name),
  }));

const Comment = z
  .object({
    id: z.number(),
    user: User,
    body: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .transform(({ user, ...comment }) => ({ ...comment, author: user?.login ?? null }));

const github = rest({
  baseUrl: `https://api.github.com/repos/${repository}`,
  headers: { "x-github-api-version": "2022-11-28" },
  auth: bearer(process.env["GITHUB_TOKEN"]),
  paginate: "link-header",
});

const issues = github.resource("issues", {
  params: { state: "all", per_page: 100 },
  schema: Issue,
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updated_at", param: "since", start: "2020-01-01T00:00:00Z" },
});

const comments = github.resource("comments", {
  path: "issues/{number}/comments",
  parent: issues,
  include: ["number"],
  params: { per_page: 100 },
  schema: Comment,
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updated_at", param: "since", start: "2020-01-01T00:00:00Z" },
});

const tap = datatap({ destination: sqlite({ database }) });

try {
  for (const attempt of ["first run", "second run"]) {
    const result = await tap.run([issues, comments]);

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
