import type { MemoryDestination } from "@datatap/core";
import type { JsonObject, JsonValue } from "@datatap/rest";
import { Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { DataPath, Word, dataAt, ENDPOINT } from "./connection.test-utils.ts";
import { server } from "./msw.test-utils.ts";

export const API = ENDPOINT;

export const TOKEN = "ghp_sekret4711";

export const ISSUES_QUERY = `query ($after: String, $since: String) {
  repository { issues(first: 3, after: $after, since: $since) {
    nodes { id title updatedAt }
    edges { node { id title updatedAt } }
    pageInfo { hasNextPage endCursor }
  } }
}`;

const Range = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const Scenario = Schema.Struct({
  titles: Schema.Array(Word).check(Schema.isMaxLength(9)),
  pageSize: Range(1, 3),
  form: Schema.Literals(["nodes", "edges"]),
  dataPath: DataPath,
});

export type Scenario = typeof Scenario.Type;

export const Crashes = Schema.Array(Range(0, 8)).check(Schema.isMaxLength(3));

export interface Seen {
  readonly run: number;
  readonly query: string;
  readonly variables: JsonObject;
  readonly authorization: string | null;
  readonly accept: string | null;
  readonly contentType: string | null;
  readonly custom: string | null;
}

export const issuesOf = (titles: ReadonlyArray<string>) =>
  titles.map((title, index) => ({ id: index + 1, title, updatedAt: index + 1 }));

const RequestBody = Schema.Struct({
  query: Schema.String,
  variables: Schema.Record(Schema.String, Schema.Json),
});

const decodeBody = Schema.decodeUnknownSync(RequestBody);

const CURSOR = "cursor-";

export const cursorAt = (offset: number) => `${CURSOR}${offset}`;

const offsetOf = (after: JsonValue | undefined) =>
  typeof after === "string" ? Number(after.slice(CURSOR.length)) : 0;

const sinceOf = (since: JsonValue | undefined) =>
  typeof since === "number" ? since : Number.parseInt(typeof since === "string" ? since : "0", 10);

export const pageBody = (
  { titles, pageSize, form, dataPath }: Scenario,
  variables: JsonObject,
): JsonValue => {
  const since = sinceOf(variables["since"]);
  const issues = issuesOf(titles).filter(({ updatedAt }) => updatedAt > since);
  const start = offsetOf(variables["after"]);
  const end = start + pageSize;
  const page = issues.slice(start, end);
  const pageInfo = { hasNextPage: end < issues.length, endCursor: cursorAt(end) };

  return dataAt(
    dataPath,
    form === "nodes"
      ? { nodes: page, pageInfo }
      : { edges: page.map((node) => ({ cursor: cursorAt(node.id), node })), pageInfo },
  );
};

export const serve = (
  scenario: Scenario,
  seen: Array<Seen>,
  run: () => number,
  respondTo: (requestNumber: number) => Response | undefined = () => undefined,
  at: string = API,
) => {
  let requestNumber = 0;

  server.resetHandlers(
    http.post(at, async ({ request }) => {
      const { query, variables } = decodeBody(await request.json());
      const number = requestNumber;

      requestNumber += 1;
      seen.push({
        run: run(),
        query,
        variables,
        authorization: request.headers.get("authorization"),
        accept: request.headers.get("accept"),
        contentType: request.headers.get("content-type"),
        custom: request.headers.get("x-custom"),
      });

      return respondTo(number) ?? HttpResponse.json(pageBody(scenario, variables));
    }),
  );
};

export const throttled = (header: "code" | "header"): Response =>
  header === "code"
    ? HttpResponse.json({
        data: null,
        errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
      })
    : HttpResponse.json(
        { errors: [{ message: "API rate limit exceeded" }] },
        { headers: { "x-ratelimit-remaining": "0" } },
      );

export const failed = (messages: ReadonlyArray<string>): Response =>
  HttpResponse.json({
    data: { repository: { issues: { nodes: [{ id: 999, title: "partial", updatedAt: 999 }] } } },
    errors: messages.map((message) => ({ message })),
  });

export const idsOf = (destination: MemoryDestination) =>
  destination.tables().length === 0 ? [] : destination.rows("issues").map((row) => row["id"]);

export const rowsOf = (destination: MemoryDestination) =>
  destination.tables().length === 0
    ? []
    : destination.rows("issues").map(({ id, title, updated_at }) => ({
        id,
        title,
        updatedAt: updated_at,
      }));
