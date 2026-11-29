import { Effect } from "effect";

import type { DatabaseSchema } from "../database-schema.ts";
import type { Destination } from "../destination.ts";
import { DestinationError } from "../errors.ts";
import { describeCause } from "../failure.ts";
import { DestinationClient } from "./client.ts";
import { decodeState } from "./run.ts";

export const describeSchema = Effect.fn("describeSchema")(function* (
  pipeline: string,
  destination: Destination,
) {
  const describe = destination.describe;

  if (describe === undefined) {
    return yield* new DestinationError({
      destination: destination.name,
      operation: "describe the schema",
      message: `The ${destination.name} destination cannot describe its schema.`,
      kind: "data",
      hint: "Use a destination that implements describe, such as sqlite or postgres.",
      cause: undefined,
    });
  }

  const client = yield* DestinationClient;
  const stored = yield* client.readState(pipeline);
  const state = yield* decodeState(pipeline, stored);
  const tables = Object.values(state.tables).toSorted((left, right) =>
    left.name < right.name ? -1 : Number(left.name > right.name),
  );

  return yield* Effect.try({
    try: (): DatabaseSchema => describe(tables),
    catch: (cause) =>
      new DestinationError({
        destination: destination.name,
        operation: "describe the schema",
        message: `${destination.name} failed to describe the schema: ${describeCause(cause)}`,
        kind: "unknown",
        cause,
      }),
  });
});
