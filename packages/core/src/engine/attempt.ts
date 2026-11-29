import { Effect, Predicate } from "effect";

import type { Destination } from "../destination.ts";
import { DestinationError } from "../errors.ts";

export const describeCause = (cause: unknown) =>
  Predicate.isError(cause) ? cause.message : String(cause);

export const attempt = <A>(destination: Destination, operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new DestinationError({
        destination: destination.name,
        operation,
        message: `${destination.name} failed to ${operation}: ${describeCause(cause)}`,
        cause,
      }),
  });
