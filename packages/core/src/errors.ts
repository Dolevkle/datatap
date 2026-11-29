import { Schema } from "effect";

import { FailureKind, isRetryableKind } from "./failure.ts";
import { ResourceOutcome } from "./outcomes.ts";

export class ExtractError extends Schema.TaggedError<
  ExtractError,
  { readonly brand: unique symbol }
>()("ExtractError", {
  resource: Schema.String,
  message: Schema.String,
  kind: FailureKind,
  hint: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class DataError extends Schema.TaggedError<DataError, { readonly brand: unique symbol }>()(
  "DataError",
  {
    resource: Schema.String,
    message: Schema.String,
    hint: Schema.optional(Schema.String),
  },
) {
  get kind(): FailureKind {
    return "data";
  }

  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class DestinationError extends Schema.TaggedError<
  DestinationError,
  { readonly brand: unique symbol }
>()("DestinationError", {
  destination: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  kind: FailureKind,
  hint: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class StateError extends Schema.TaggedError<StateError, { readonly brand: unique symbol }>()(
  "StateError",
  {
    pipeline: Schema.String,
    message: Schema.String,
    hint: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  get kind(): FailureKind {
    return "data";
  }

  get retryable() {
    return isRetryableKind(this.kind);
  }
}

const PipelineError = Schema.Union([ExtractError, DataError, DestinationError, StateError]);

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
