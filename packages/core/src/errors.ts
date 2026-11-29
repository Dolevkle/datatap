import { Predicate, Schema } from "effect";

/** A resource's `load` function threw or its iterator failed. */
export class ExtractError extends Schema.TaggedError<
  ExtractError,
  { readonly brand: unique symbol }
>()("ExtractError", {
  resource: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** A resource yielded data that cannot be loaded, such as a record without its primary key. */
export class DataError extends Schema.TaggedError<DataError, { readonly brand: unique symbol }>()(
  "DataError",
  {
    resource: Schema.String,
    message: Schema.String,
  },
) {}

/** The destination failed to connect, write or commit. */
export class DestinationError extends Schema.TaggedError<
  DestinationError,
  { readonly brand: unique symbol }
>()("DestinationError", {
  destination: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The stored pipeline state could not be read. */
export class StateError extends Schema.TaggedError<StateError, { readonly brand: unique symbol }>()(
  "StateError",
  {
    pipeline: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/** Every error a pipeline run can reject with. Switch on `_tag` to tell them apart. */
export type PipelineError = ExtractError | DataError | DestinationError | StateError;

export const describeCause = (cause: unknown) =>
  Predicate.isError(cause) ? cause.message : String(cause);
