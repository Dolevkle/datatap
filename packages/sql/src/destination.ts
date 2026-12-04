import type { Destination, FailureClassification } from "@datatap/core";
import { fromEffect } from "@datatap/core/internal";
import type { DriverError } from "@datatap/core/internal";
import { Effect, Layer } from "effect";

import { sqlConnection } from "./connection.ts";
import type { SqlDriver } from "./driver.ts";

export interface SqlDestinationOptions {
  readonly name: string;
  readonly driver: Layer.Layer<SqlDriver, DriverError>;
  readonly classify: (error: unknown) => FailureClassification | undefined;
}

export const sqlDestination = (options: SqlDestinationOptions): Destination =>
  fromEffect(
    options.name,
    Layer.build(options.driver).pipe(
      Effect.flatMap((context) => Effect.provideContext(sqlConnection, context)),
    ),
    options.classify,
  );
