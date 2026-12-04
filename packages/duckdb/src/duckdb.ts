import type { Destination } from "@datatap/core";
import { sqlDestination } from "@datatap/sql";

import { duckdbDriver } from "./driver.ts";
import type { DuckdbSource } from "./driver.ts";
import { classifyDuckdbError } from "./failures.ts";

export type DuckdbOptions = DuckdbSource;

export const duckdb = (options: DuckdbOptions): Destination =>
  sqlDestination({
    name: "duckdb",
    driver: duckdbDriver(options),
    classify: classifyDuckdbError,
  });
