import type { SqlDialect } from "@datatap/sql";

import { toUtcTimestamp } from "./timestamp.ts";

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

export const sqliteDialect: SqlDialect = {
  table: quote,
  identifier: quote,
  types: {
    text: "TEXT",
    bigint: "INTEGER",
    double: "REAL",
    bool: "INTEGER",
    timestamp: "TEXT",
    json: "TEXT",
  },
  stateTypes: { state: "TEXT", updatedAt: "TEXT" },
  placeholder: () => "?",
  maxParameters: 32_766,
  value: (type, value) =>
    type === "timestamp" && typeof value === "string" ? toUtcTimestamp(value) : (value ?? null),
  stateTableExists: {
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_datatap_state'",
    values: [],
  },
};
