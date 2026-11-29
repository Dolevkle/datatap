import { Schema } from "effect";

export class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("RequestError", { url: Schema.String, message: Schema.String, cause: Schema.Defect() }) {}

export class HttpError extends Schema.TaggedError<HttpError, { readonly brand: unique symbol }>()(
  "HttpError",
  {
    url: Schema.String,
    status: Schema.Int,
    message: Schema.String,
    retryAfterMs: Schema.UndefinedOr(Schema.Finite),
  },
) {}

export class ResponseError extends Schema.TaggedError<
  ResponseError,
  { readonly brand: unique symbol }
>()("ResponseError", { url: Schema.String, message: Schema.String, cause: Schema.Defect() }) {}

export class PaginationError extends Schema.TaggedError<
  PaginationError,
  { readonly brand: unique symbol }
>()("PaginationError", { url: Schema.String, message: Schema.String }) {}

export type RestError = RequestError | HttpError | ResponseError | PaginationError;
