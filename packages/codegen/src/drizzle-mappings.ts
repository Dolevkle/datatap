import type { ColumnType, Dialect } from "@datatap/core";

interface ColumnMapping {
  readonly builder: string;
  readonly options: ReadonlyArray<string>;
}

export interface DialectMapping {
  readonly module: string;
  readonly table: string;
  readonly schema: string | undefined;
  readonly columns: Readonly<Record<ColumnType, ColumnMapping>>;
}

export const PRIMARY_KEY_BUILDER = "primaryKey";

export const DRIZZLE_DIALECTS = {
  postgres: {
    module: "drizzle-orm/pg-core",
    table: "pgTable",
    schema: "pgSchema",
    columns: {
      text: { builder: "text", options: [] },
      bigint: { builder: "bigint", options: ['mode: "bigint"'] },
      double: { builder: "doublePrecision", options: [] },
      bool: { builder: "boolean", options: [] },
      timestamp: { builder: "timestamp", options: ["withTimezone: true", 'mode: "string"'] },
      json: { builder: "jsonb", options: [] },
    },
  },
  sqlite: {
    module: "drizzle-orm/sqlite-core",
    table: "sqliteTable",
    schema: undefined,
    columns: {
      text: { builder: "text", options: [] },
      bigint: { builder: "integer", options: ['mode: "number"'] },
      double: { builder: "real", options: [] },
      bool: { builder: "integer", options: ['mode: "boolean"'] },
      timestamp: { builder: "text", options: [] },
      json: { builder: "text", options: ['mode: "json"'] },
    },
  },
} satisfies Record<Dialect, DialectMapping>;
