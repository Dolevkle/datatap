import type { Destination } from "@datatap/core";
import { fromEffect } from "@datatap/core/internal";
import { Effect, Layer } from "effect";

import { ClickhouseClient } from "./client.ts";
import type { ClickhouseSource } from "./client.ts";
import { classifyClickhouseError } from "./failures.ts";
import { connection } from "./protocol.ts";

export type ClickhouseOptions = ClickhouseSource;

export const clickhouse = (options: ClickhouseOptions): Destination =>
  fromEffect(
    "clickhouse",
    Layer.build(ClickhouseClient.layer(options)).pipe(
      Effect.flatMap((context) => Effect.provideContext(connection, context)),
    ),
    classifyClickhouseError,
  );
