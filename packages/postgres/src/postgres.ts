import type { Destination } from "@datatap/core";
import { sqlDestination } from "@datatap/sql";

import { postgresDriver } from "./driver.ts";
import type { PostgresSource } from "./driver.ts";
import { classifyPostgresError } from "./failures.ts";

export type PostgresOptions = PostgresSource & { readonly schema?: string | undefined };

export const postgres = (options: PostgresOptions): Destination =>
  sqlDestination({
    name: "postgres",
    driver: postgresDriver(options, options.schema ?? "public"),
    classify: classifyPostgresError,
  });
