import type { Destination } from "@datatap/core";
import { sqlDestination } from "@datatap/sql";

import type { DuckdbLocation } from "./connection.ts";
import { duckdbDriver } from "./driver.ts";
import { classifyDuckdbError } from "./failures.ts";

export type DuckdbOptions = DuckdbLocation;

export const duckdb = (options: DuckdbOptions): Destination =>
  sqlDestination({
    name: "duckdb",
    driver: duckdbDriver(options),
    classify: classifyDuckdbError,
  });
