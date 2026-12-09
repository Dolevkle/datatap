import type { DriverError } from "@datatap/core/internal";
import { Context } from "effect";
import type { Effect } from "effect";

import type { SqlDialect } from "./dialect.ts";
import type { SqlStatement } from "./statement.ts";

export type SourceValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | ReadonlyArray<SourceValue>
  | { readonly [key: string]: SourceValue };

export type SourceRow = Readonly<Record<string, SourceValue>>;

export type KeyPlaceholder = (column: string, placeholder: string) => string;

export interface TableReading {
  readonly columns: string;
  readonly keyPlaceholder: KeyPlaceholder;
}

export class SqlReader extends Context.Service<
  SqlReader,
  {
    readonly dialect: Pick<SqlDialect, "table" | "identifier" | "placeholder" | "nullsFirst">;
    readonly query: (
      statement: SqlStatement,
    ) => Effect.Effect<ReadonlyArray<SourceRow>, DriverError>;
    readonly reading?: (table: string) => Effect.Effect<TableReading, DriverError>;
  }
>()("@datatap/sql/SqlReader") {}
