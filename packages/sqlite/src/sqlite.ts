import type { Destination } from "@datatap/core";
import { sqlDestination } from "@datatap/sql";

import type { SqliteLocation } from "./connection.ts";
import { busyTimeoutOf } from "./busy.ts";
import { sqliteDriver } from "./driver.ts";
import { classifySqliteError } from "./failures.ts";

export type SqliteOptions = SqliteLocation & { readonly busyTimeoutMs?: number | undefined };

export const sqlite = (options: SqliteOptions): Destination =>
  sqlDestination({
    name: "sqlite",
    driver: sqliteDriver(options, busyTimeoutOf(options.busyTimeoutMs)),
    classify: classifySqliteError,
  });
