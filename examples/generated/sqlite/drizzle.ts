import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const issues = sqliteTable("issues", {
  _datatap_load_id: text("_datatap_load_id"),
  id: integer("id", { mode: "number" }).primaryKey(),
  number: integer("number", { mode: "number" }),
  title: text("title"),
  state: text("state"),
  author: text("author"),
  is_pull_request: integer("is_pull_request", { mode: "boolean" }),
  labels: text("labels", { mode: "json" }),
  created_at: text("created_at"),
  updated_at: text("updated_at"),
  closed_at: text("closed_at"),
});

export type IssuesRow = typeof issues.$inferSelect;
