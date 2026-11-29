import { Schema } from "effect";

/** The request never got a response: DNS, TLS, connection reset or a timeout. Retried. */
export class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("RequestError", { url: Schema.String, message: Schema.String, cause: Schema.Defect() }) {}

/** The server answered with an error status. 408, 429 and 5xx are retried, others fail at once. */
export class HttpError extends Schema.TaggedError<HttpError, { readonly brand: unique symbol }>()(
  "HttpError",
  {
    url: Schema.String,
    status: Schema.Int,
    message: Schema.String,
    retryAfterMs: Schema.UndefinedOr(Schema.Finite),
  },
) {}

/** The response was not JSON, or its records were not where `dataPath` said. */
export class ResponseError extends Schema.TaggedError<
  ResponseError,
  { readonly brand: unique symbol }
>()("ResponseError", { url: Schema.String, message: Schema.String, cause: Schema.Defect() }) {}

/** The paginator could not read the next page, or would request a page it already fetched. */
export class PaginationError extends Schema.TaggedError<
  PaginationError,
  { readonly brand: unique symbol }
>()("PaginationError", { url: Schema.String, message: Schema.String }) {}

/** Every error the REST source can raise. A pipeline run wraps it in an `ExtractError`. */
export type RestError = RequestError | HttpError | ResponseError | PaginationError;
