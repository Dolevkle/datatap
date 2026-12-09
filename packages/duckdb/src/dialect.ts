import { castStateAsText, onConflictDoUpdate, orderNullsFirst } from "@datatap/sql";
import type { SqlDialect } from "@datatap/sql";

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const types = {
  text: "VARCHAR",
  bigint: "BIGINT",
  double: "DOUBLE",
  bool: "BOOLEAN",
  timestamp: "TIMESTAMPTZ",
  json: "JSON",
} as const;

export const duckdbDialect: SqlDialect = {
  table: quote,
  identifier: quote,
  types,
  keyTypes: types,
  stateTypes: { state: "JSON", updatedAt: "TIMESTAMPTZ" },
  placeholder: () => "?",
  maxParameters: 32_766,
  value: (type, value) =>
    type === "timestamp" && typeof value === "string" ? value.toUpperCase() : (value ?? null),
  onConflict: onConflictDoUpdate,
  stateText: castStateAsText,
  nullsFirst: orderNullsFirst,
  stateTableExists: {
    sql: "SELECT 1 FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema = current_schema() AND table_name = '_datatap_state'",
    values: [],
  },
};
