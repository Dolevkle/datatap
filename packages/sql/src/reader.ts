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

export class SqlReader extends Context.Service<
  SqlReader,
  {
    readonly dialect: Pick<SqlDialect, "table" | "identifier" | "placeholder">;
    readonly query: (
      statement: SqlStatement,
    ) => Effect.Effect<ReadonlyArray<SourceRow>, DriverError>;
  }
>()("@datatap/sql/SqlReader") {}
