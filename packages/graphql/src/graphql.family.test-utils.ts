import type { JsonObject, JsonValue } from "@datatap/rest";
import { Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { server } from "./msw.test-utils.ts";
import { graphql } from "./index.ts";

export const FAMILY_API = "https://family.example.com/graphql";

const SMALL = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }));

export const Layout = Schema.Array(Schema.Array(SMALL).check(Schema.isMaxLength(3))).check(
  Schema.isBetweenLength(1, 4),
);

export type Layout = typeof Layout.Type;

export const PageSize = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }));

export const ISSUES_QUERY =
  "query ($after: String, $since: Int) { repository { issues(first: 2, after: $after, since: $since) { nodes { number title } totalCount pageInfo { hasNextPage endCursor } } } }";

export const COMMENTS_QUERY =
  "query ($number: Int!, $after: String) { repository { issue(number: $number) { comments(first: 2, after: $after) { nodes { id body } totalCount pageInfo { hasNextPage endCursor } } } } }";

const REACTIONS_QUERY =
  "query ($commentId: Int!, $after: String) { repository { comment(id: $commentId) { reactions(first: 2, after: $after) { nodes { id kind } totalCount pageInfo { hasNextPage endCursor } } } } }";

export const ISSUES_PATH = "repository.issues";

export const COMMENTS_PATH = "repository.issue.comments";

const REACTIONS_PATH = "repository.comment.reactions";

export const numberOf = (issue: number) => 100 + issue;

export const commentIdOf = (issue: number, comment: number) => numberOf(issue) * 10 + comment;

export const reactionIdOf = (issue: number, comment: number, reaction: number) =>
  commentIdOf(issue, comment) * 10 + reaction;

export type Kind = "issues" | "comments" | "reactions";

export interface Seen {
  readonly kind: Kind;
  readonly variables: JsonObject;
}

const RequestBody = Schema.Struct({
  query: Schema.String,
  variables: Schema.Record(Schema.String, Schema.Json),
});

const decodeBody = Schema.decodeUnknownSync(RequestBody);

const kindOf = (query: string): Kind =>
  query === ISSUES_QUERY ? "issues" : query === COMMENTS_QUERY ? "comments" : "reactions";

const cursorAt = (offset: number) => `c${offset}`;

const connection = (
  items: ReadonlyArray<JsonObject>,
  variables: JsonObject,
  pageSize: number,
): JsonObject => {
  const { after } = variables;
  const start = typeof after === "string" ? Number(after.slice(1)) : 0;
  const end = start + pageSize;

  return {
    nodes: items.slice(start, end),
    totalCount: items.length,
    pageInfo: { hasNextPage: end < items.length, endCursor: cursorAt(end) },
  };
};

export interface Tweaks {
  readonly issueOf?: ((issue: number) => JsonObject) | undefined;
  readonly commentOf?: ((issue: number, comment: number) => JsonObject) | undefined;
}

const issueAt = (issue: number): JsonObject => ({ number: numberOf(issue), title: `t${issue}` });

const commentAt = (issue: number, comment: number): JsonObject => ({
  id: commentIdOf(issue, comment),
  body: `b${comment}`,
});

export const serveFamily = (
  layout: Layout,
  pageSize: number,
  seen: Array<Seen>,
  tweaks: Tweaks = {},
) => {
  const { issueOf = issueAt, commentOf = commentAt } = tweaks;

  server.resetHandlers(
    http.post(FAMILY_API, async ({ request }) => {
      const { query, variables } = decodeBody(await request.json());
      const kind = kindOf(query);

      seen.push({ kind, variables });

      if (kind === "issues") {
        const since = variables["since"];
        const issues = layout
          .map((_, issue) => issueOf(issue))
          .filter((node) => typeof since !== "number" || Number(node["number"]) > since);

        return HttpResponse.json({
          data: { repository: { issues: connection(issues, variables, pageSize) } },
        });
      }

      if (kind === "comments") {
        const issue = layout.findIndex((_, index) => numberOf(index) === variables["number"]);
        const comments = (layout[issue] ?? []).map((_, comment) => commentOf(issue, comment));

        return HttpResponse.json({
          data: {
            repository: { issue: { comments: connection(comments, variables, pageSize) } },
          },
        });
      }

      const reactions = layout.flatMap((counts, issue) =>
        counts.flatMap((count, comment) =>
          commentIdOf(issue, comment) === variables["commentId"]
            ? Array.from({ length: count }, (__, reaction) => ({
                id: reactionIdOf(issue, comment, reaction),
                kind: "heart",
              }))
            : [],
        ),
      );

      return HttpResponse.json({
        data: {
          repository: { comment: { reactions: connection(reactions, variables, pageSize) } },
        },
      });
    }),
  );
};

const pagesOf = (count: number, pageSize: number) => Math.max(1, Math.ceil(count / pageSize));

export const pageVariables = (
  base: JsonObject,
  count: number,
  pageSize: number,
): ReadonlyArray<JsonObject> =>
  Array.from({ length: pagesOf(count, pageSize) }, (_, page) =>
    page === 0 ? base : { ...base, after: cursorAt(page * pageSize) },
  );

export const family = (concurrency?: number) => {
  const api = graphql({
    url: FAMILY_API,
    retry: { maxRetries: 0 },
    concurrency,
  });
  const issues = api.resource("issues", { query: ISSUES_QUERY, dataPath: ISSUES_PATH });
  const comments = api.resource("comments", {
    query: COMMENTS_QUERY,
    dataPath: COMMENTS_PATH,
    parent: issues,
    parentVariables: { number: "number" },
    include: ["number"],
  });
  const reactions = api.resource("reactions", {
    query: REACTIONS_QUERY,
    dataPath: REACTIONS_PATH,
    parent: comments,
    parentVariables: { commentId: "id" },
    include: ["id"],
  });

  return { api, issues, comments, reactions };
};

export const sortedJson = (values: ReadonlyArray<JsonValue>) =>
  values.map((value) => JSON.stringify(value)).toSorted();
