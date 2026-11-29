import { Schema } from "effect";

import { DataError, DestinationError, ExtractError, StateError } from "./errors.ts";
import type { FailureKind } from "./failure.ts";
import { isRetryableKind } from "./failure.ts";
import { ResourceOutcome } from "./outcomes.ts";

export class CancelledError extends Schema.TaggedError<
  CancelledError,
  { readonly brand: unique symbol }
>()("CancelledError", {
  pipeline: Schema.String,
  message: Schema.String,
  hint: Schema.optional(Schema.String),
}) {
  get kind(): FailureKind {
    return "cancelled";
  }

  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export const PipelineError = Schema.Union([
  ExtractError,
  DataError,
  DestinationError,
  StateError,
  CancelledError,
]);

export type PipelineError = typeof PipelineError.Type;

export class RunError extends Schema.TaggedError<RunError, { readonly brand: unique symbol }>()(
  "RunError",
  {
    pipeline: Schema.String,
    loadId: Schema.String,
    message: Schema.String,
    resources: Schema.Array(ResourceOutcome),
    cause: PipelineError,
  },
) {
  get kind() {
    return this.cause.kind;
  }

  get retryable() {
    return this.cause.retryable;
  }

  get hint() {
    return this.cause.hint;
  }
}
