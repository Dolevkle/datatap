import type {
  ColumnType,
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  Dialect,
  DriverType,
} from "@datatap/core";

const DRIVER_TYPES: Readonly<Record<Dialect, Readonly<Record<ColumnType, DriverType>>>> = {
  postgres: {
    text: "string",
    bigint: "string",
    double: "number",
    bool: "boolean",
    timestamp: "Date",
    json: "unknown",
  },
  sqlite: {
    text: "string",
    bigint: "number",
    double: "number",
    bool: "number",
    timestamp: "string",
    json: "string",
  },
};

export const column = (
  dialect: Dialect,
  name: string,
  type: ColumnType,
  primaryKey = false,
): DatabaseColumn => ({
  name,
  type,
  sqlType: type,
  driverType: DRIVER_TYPES[dialect][type],
  primaryKey,
});

export const table = (name: string, columns: ReadonlyArray<DatabaseColumn>): DatabaseTable => ({
  name,
  columns,
});

export const schema = (
  dialect: Dialect,
  namespace: string | undefined,
  tables: ReadonlyArray<DatabaseTable>,
): DatabaseSchema => ({ dialect, namespace, tables });
