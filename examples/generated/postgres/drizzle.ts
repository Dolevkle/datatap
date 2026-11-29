import { bigint, boolean, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core";

const github = pgSchema("github");

export const issues = github.table("issues", {
  _datatap_load_id: text("_datatap_load_id"),
  id: bigint("id", { mode: "number" }).primaryKey(),
  number: bigint("number", { mode: "number" }),
  title: text("title"),
  state: text("state"),
  author: text("author"),
  is_pull_request: boolean("is_pull_request"),
  labels: jsonb("labels"),
  created_at: timestamp("created_at", { withTimezone: true, mode: "string" }),
  updated_at: timestamp("updated_at", { withTimezone: true, mode: "string" }),
  closed_at: timestamp("closed_at", { withTimezone: true, mode: "string" }),
});

export type IssuesRow = typeof issues.$inferSelect;
