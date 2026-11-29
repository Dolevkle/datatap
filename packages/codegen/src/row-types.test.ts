import { describe, expect, it } from "vite-plus/test";

import { rowTypes } from "./row-types.ts";
import { column, schema, table } from "./schemas.fixture.ts";

describe("rowTypes", () => {
  it("writes an interface per table typed as the driver returns values", () => {
    const issues = table("issues", [
      column("postgres", "_datatap_load_id", "text"),
      column("postgres", "id", "bigint", true),
      column("postgres", "title", "text"),
      column("postgres", "is_pull_request", "bool"),
      column("postgres", "labels", "json"),
      column("postgres", "updated_at", "timestamp"),
      column("postgres", "score", "double"),
    ]);

    expect(rowTypes(schema("postgres", "github", [issues]))).toBe(
      `export interface IssuesRow {
  _datatap_load_id: string | null;
  id: string;
  title: string | null;
  is_pull_request: boolean | null;
  labels: unknown;
  updated_at: Date | null;
  score: number | null;
}
`,
    );
  });

  it("types sqlite values as node:sqlite returns them", () => {
    const events = table("events", [
      column("sqlite", "id", "bigint", true),
      column("sqlite", "done", "bool"),
      column("sqlite", "at", "timestamp"),
      column("sqlite", "payload", "json"),
    ]);

    expect(rowTypes(schema("sqlite", undefined, [events]))).toBe(
      `export interface EventsRow {
  id: number;
  done: number | null;
  at: string | null;
  payload: string | null;
}
`,
    );
  });

  it("drops nullability for every column of a composite key", () => {
    const members = table("members", [
      column("sqlite", "team", "text", true),
      column("sqlite", "user", "text", true),
      column("sqlite", "role", "text"),
    ]);

    expect(rowTypes(schema("sqlite", undefined, [members]))).toBe(
      `export interface MembersRow {
  team: string;
  user: string;
  role: string | null;
}
`,
    );
  });

  it("quotes keys that are not identifiers and handles tables without columns", () => {
    const odd = table("odd", [column("sqlite", "my col", "text"), column("sqlite", "a-b", "text")]);

    expect(rowTypes(schema("sqlite", undefined, [odd, table("bare", [])]))).toBe(
      `export interface BareRow {}

export interface OddRow {
  "my col": string | null;
  "a-b": string | null;
}
`,
    );
  });

  it("gives tables that share a PascalCase name distinct names", () => {
    const text = [column("sqlite", "x", "text")];
    const output = rowTypes(
      schema("sqlite", undefined, [
        table("pull_requests", text),
        table("pullRequests", text),
        table("pull__requests", text),
        table("PullRequests", text),
      ]),
    );

    const names = [...output.matchAll(/export interface (\w+)/g)].map((match) => match[1]);

    expect(names).toStrictEqual([
      "PullRequestsRow",
      "PullRequestsRow2",
      "PullRequestsRow3",
      "PullRequestsRow4",
    ]);
  });

  it("names tables that start with a digit or have no letters", () => {
    const text = [column("sqlite", "x", "text")];
    const output = rowTypes(
      schema("sqlite", undefined, [table("2fa", text), table("___", text), table("class", text)]),
    );

    expect(output).toContain("export interface _2faRow {");
    expect(output).toContain("export interface TableRow {");
    expect(output).toContain("export interface ClassRow {");
  });

  it("is stable regardless of table order", () => {
    const text = [column("sqlite", "x", "text")];
    const forward = schema("sqlite", undefined, [table("a_b", text), table("aB", text)]);
    const backward = schema("sqlite", undefined, [table("aB", text), table("a_b", text)]);

    expect(rowTypes(forward)).toBe(rowTypes(backward));
    expect(rowTypes(forward)).toBe(rowTypes(forward));
  });

  it("writes an empty module for an empty schema", () => {
    expect(rowTypes(schema("sqlite", undefined, []))).toBe("export {};\n");
  });
});
