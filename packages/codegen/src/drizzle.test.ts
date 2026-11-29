import { describe, expect, it } from "vite-plus/test";

import { drizzleSchema } from "./drizzle.ts";
import { column, schema, table } from "./schemas.fixture.ts";

describe("drizzleSchema", () => {
  it("writes a pgSchema table for a non-public namespace", () => {
    const issues = table("issues", [
      column("postgres", "_datatap_load_id", "text"),
      column("postgres", "id", "bigint", true),
      column("postgres", "title", "text"),
      column("postgres", "is_pull_request", "bool"),
      column("postgres", "labels", "json"),
      column("postgres", "updated_at", "timestamp"),
    ]);

    expect(drizzleSchema(schema("postgres", "github", [issues]))).toBe(
      `import { bigint, boolean, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core";

const github = pgSchema("github");

export const issues = github.table("issues", {
  _datatap_load_id: text("_datatap_load_id"),
  id: bigint("id", { mode: "number" }).primaryKey(),
  title: text("title"),
  is_pull_request: boolean("is_pull_request"),
  labels: jsonb("labels"),
  updated_at: timestamp("updated_at", { withTimezone: true, mode: "string" }),
});

export type IssuesRow = typeof issues.$inferSelect;
`,
    );
  });

  it("writes pgTable for the public namespace and imports only used builders", () => {
    const scores = table("scores", [column("postgres", "value", "double")]);

    expect(drizzleSchema(schema("postgres", "public", [scores]))).toBe(
      `import { doublePrecision, pgTable } from "drizzle-orm/pg-core";

export const scores = pgTable("scores", {
  value: doublePrecision("value"),
});

export type ScoresRow = typeof scores.$inferSelect;
`,
    );
  });

  it("writes sqlite tables with the sqlite-core builders", () => {
    const events = table("events", [
      column("sqlite", "id", "bigint", true),
      column("sqlite", "done", "bool"),
      column("sqlite", "ratio", "double"),
      column("sqlite", "at", "timestamp"),
      column("sqlite", "payload", "json"),
    ]);

    expect(drizzleSchema(schema("sqlite", undefined, [events]))).toBe(
      `import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const events = sqliteTable("events", {
  id: integer("id", { mode: "number" }).primaryKey(),
  done: integer("done", { mode: "boolean" }),
  ratio: real("ratio"),
  at: text("at"),
  payload: text("payload", { mode: "json" }),
});

export type EventsRow = typeof events.$inferSelect;
`,
    );
  });

  it("writes a composite key as a table extra", () => {
    const members = table("members", [
      column("sqlite", "team", "text", true),
      column("sqlite", "user", "text", true),
      column("sqlite", "role", "text"),
    ]);

    expect(drizzleSchema(schema("sqlite", undefined, [members]))).toBe(
      `import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const members = sqliteTable("members", {
  team: text("team"),
  user: text("user"),
  role: text("role"),
}, (table) => [primaryKey({ columns: [table.team, table.user] })]);

export type MembersRow = typeof members.$inferSelect;
`,
    );
  });

  it("escapes reserved words and quotes keys that are not identifiers", () => {
    const reserved = table("class", [
      column("sqlite", "my col", "text"),
      column("sqlite", "a-b", "text", true),
    ]);

    expect(drizzleSchema(schema("sqlite", undefined, [reserved]))).toBe(
      `import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const class_ = sqliteTable("class", {
  "my col": text("my col"),
  "a-b": text("a-b").primaryKey(),
});

export type ClassRow = typeof class_.$inferSelect;
`,
    );
  });

  it("keeps every exported name distinct when table names collide", () => {
    const text = [column("postgres", "x", "text")];
    const output = drizzleSchema(
      schema("postgres", "text", [
        table("pull_requests", text),
        table("pullRequests", text),
        table("text", text),
        table("pgTable", text),
        table("PullRequestsRow", text),
        table("class", text),
        table("class_", text),
      ]),
    );
    const exported = [...output.matchAll(/^export (?:const|type) (\w+)/gm)].map(
      (match) => match[1],
    );

    expect(new Set(exported).size).toBe(exported.length);
    expect(exported).toHaveLength(14);
    expect(output).toContain('const text3 = pgSchema("text");');
    expect(output).toContain('export const text2 = text3.table("text", {');
    expect(output).toContain('export const pgTable2 = text3.table("pgTable", {');
    expect(output).toContain('export const class_2 = text3.table("class_", {');
    expect(output).toContain("export type PullRequestsRow2 = typeof pull_requests.$inferSelect;");
  });

  it("uses the shortened physical names", () => {
    const longName = `${"a".repeat(54)}_1a2b3c4d`;
    const wide = table(longName, [column("postgres", longName, "text")]);

    const output = drizzleSchema(schema("postgres", "public", [wide]));

    expect(output).toContain(`export const ${longName} = pgTable("${longName}", {`);
    expect(output).toContain(`  ${longName}: text("${longName}"),`);
  });

  it("writes tables without columns and an empty module for an empty schema", () => {
    expect(drizzleSchema(schema("sqlite", undefined, [table("bare", [])]))).toBe(
      `import { sqliteTable } from "drizzle-orm/sqlite-core";

export const bare = sqliteTable("bare", {});

export type BareRow = typeof bare.$inferSelect;
`,
    );
    expect(drizzleSchema(schema("postgres", "github", []))).toBe("export {};\n");
  });

  it("is stable regardless of table order", () => {
    const text = [column("sqlite", "x", "text")];
    const forward = schema("sqlite", undefined, [table("b", text), table("a", text)]);
    const backward = schema("sqlite", undefined, [table("a", text), table("b", text)]);

    expect(drizzleSchema(forward)).toBe(drizzleSchema(backward));
  });
});
