import { Predicate, Schema } from "effect";

export class ExtractError extends Schema.TaggedError<
  ExtractError,
  { readonly brand: unique symbol }
>()("ExtractError", {
  resource: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class DataError extends Schema.TaggedError<DataError, { readonly brand: unique symbol }>()(
  "DataError",
  {
    resource: Schema.String,
    message: Schema.String,
  },
) {}

export class DestinationError extends Schema.TaggedError<
  DestinationError,
  { readonly brand: unique symbol }
>()("DestinationError", {
  destination: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class StateError extends Schema.TaggedError<StateError, { readonly brand: unique symbol }>()(
  "StateError",
  {
    pipeline: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type PipelineError = ExtractError | DataError | DestinationError | StateError;

export const describeCause = (cause: unknown) =>
  Predicate.isError(cause) ? cause.message : String(cause);
