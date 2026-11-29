import type { DatabaseColumn, DatabaseSchema } from "@datatap/core";

import { nameTables } from "./naming.ts";
import type { TableNames } from "./naming.ts";
import { propertyKey } from "./syntax.ts";

const propertyType = ({ driverType, primaryKey }: DatabaseColumn) =>
  primaryKey || driverType === "unknown" ? driverType : `${driverType} | null`;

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
