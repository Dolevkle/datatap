import type { ColumnType } from "./schema/types.ts";

export type Dialect = "postgres" | "sqlite";

export type DriverType = "string" | "number" | "bigint" | "boolean" | "Date" | "unknown";

export interface DatabaseColumn {
  readonly name: string;
  readonly type: ColumnType;
  readonly sqlType: string;
  readonly driverType: DriverType;
  readonly primaryKey: boolean;
}

export interface DatabaseTable {
  readonly name: string;
  readonly columns: ReadonlyArray<DatabaseColumn>;
}

export interface DatabaseSchema {
  readonly dialect: Dialect;
  readonly namespace: string | undefined;
  readonly tables: ReadonlyArray<DatabaseTable>;
}
