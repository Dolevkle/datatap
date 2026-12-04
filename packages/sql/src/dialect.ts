import type { ColumnType, Row } from "@datatap/core";

import type { SqlStatement, SqlValue } from "./statement.ts";

export interface SqlDialect {
  readonly table: (name: string) => string;
  readonly identifier: (name: string) => string;
  readonly types: Readonly<Record<ColumnType, string>>;
  readonly stateTypes: { readonly state: string; readonly updatedAt: string };
  readonly placeholder: (position: number) => string;
  readonly maxParameters: number;
  readonly value: (type: ColumnType, value: Row[string] | undefined) => SqlValue;
  readonly stateTableExists: SqlStatement;
}
