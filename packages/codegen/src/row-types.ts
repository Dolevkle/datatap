import type { DatabaseColumn, DatabaseSchema, DriverType } from "@datatap/core";

import { nameTables } from "./naming.ts";
import type { TableNames } from "./naming.ts";
import { propertyKey } from "./syntax.ts";

const TYPESCRIPT_TYPES = {
  string: "string",
  number: "number",
  bigint: "bigint",
  boolean: "boolean",
  Date: "Date",
  unknown: "unknown",
} as const satisfies Record<DriverType, string>;

const propertyType = (column: DatabaseColumn) => {
  const type = TYPESCRIPT_TYPES[column.driverType];

  return column.primaryKey || column.driverType === "unknown" ? type : `${type} | null`;
};

const renderInterface = ({ table, rowName }: TableNames) => {
  if (table.columns.length === 0) {
    return `export interface ${rowName} {}`;
  }

  const properties = table.columns.map(
    (column) => `  ${propertyKey(column.name)}: ${propertyType(column)};`,
  );

  return [`export interface ${rowName} {`, ...properties, "}"].join("\n");
};

export const rowTypes = (schema: DatabaseSchema) => {
  if (schema.tables.length === 0) {
    return "export {};\n";
  }

  return `${nameTables(schema.tables, new Set()).map(renderInterface).join("\n\n")}\n`;
};
