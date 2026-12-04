import type { DriverError } from "@datatap/core/internal";
import { Context } from "effect";
import type { Effect } from "effect";

import type { SqlDialect } from "./dialect.ts";
import type { SqlStatement } from "./statement.ts";

export interface OpenTransaction {
  readonly commit: Effect.Effect<void, DriverError>;
  readonly rollback: Effect.Effect<void, DriverError>;
}

export class SqlDriver extends Context.Service<
  SqlDriver,
  {
    readonly dialect: SqlDialect;
    readonly execute: (statement: SqlStatement) => Effect.Effect<void, DriverError>;
    readonly query: (statement: SqlStatement) => Effect.Effect<ReadonlyArray<unknown>, DriverError>;
    readonly open: (table: string) => Effect.Effect<OpenTransaction, DriverError>;
  }
>()("@datatap/sql/SqlDriver") {}
