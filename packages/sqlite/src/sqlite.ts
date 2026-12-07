import type { Destination } from "@datatap/core";
import { sqlDestination } from "@datatap/sql";

import type { SqliteLocation } from "./connection.ts";
import { sqliteDriver } from "./driver.ts";
import { classifySqliteError } from "./failures.ts";

export type SqliteOptions = SqliteLocation & { readonly busyTimeoutMs?: number | undefined };

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export const sqlite = (options: SqliteOptions): Destination => {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;

  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new TypeError(`busyTimeoutMs must be a non-negative integer, got ${busyTimeoutMs}.`);
  }

  return sqlDestination({
    name: "sqlite",
    driver: sqliteDriver(options, busyTimeoutMs),
    classify: classifySqliteError,
  });
};
