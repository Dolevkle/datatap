import type { Destination } from "@datatap/core";
import { fromEffect } from "@datatap/core/internal";
import { Effect, Layer } from "effect";

import { MysqlClient } from "./connection.ts";
import type { MysqlLocation } from "./connection.ts";
import { classifyMysqlError } from "./failures.ts";
import { mysqlConnection } from "./transaction.ts";

export type MysqlOptions = MysqlLocation & { readonly database?: string | undefined };

export const mysql = (options: MysqlOptions): Destination =>
  fromEffect(
    "mysql",
    Layer.build(MysqlClient.layer(options, options.database)).pipe(
      Effect.flatMap((context) => Effect.provideContext(mysqlConnection, context)),
    ),
    classifyMysqlError,
  );
