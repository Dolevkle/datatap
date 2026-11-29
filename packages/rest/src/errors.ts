import type { FailureKind } from "@datatap/core";
import { Schema } from "effect";

import { failureKindOfStatus, hintForStatus } from "./timing.ts";

export class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("RequestError", { url: Schema.String, message: Schema.String, cause: Schema.Defect() }) {
  get kind(): FailureKind {
    return "transient";
  }
}

export class HttpError extends Schema.TaggedError<HttpError, { readonly brand: unique symbol }>()(
  "HttpError",
  {
    url: Schema.String,
    status: Schema.Int,
    message: Schema.String,
    retryAfterMs: Schema.UndefinedOr(Schema.Finite),
  },
) {
  get kind() {
    return failureKindOfStatus(this.status);
  }

  get hint() {
    return hintForStatus(this.status);
  }
}

export class ResponseError extends Schema.TaggedError<
  ResponseError,
  { readonly brand: unique symbol }
>()("ResponseError", { url: Schema.String, message: Schema.String, cause: Schema.Defect() }) {
  get kind(): FailureKind {
    return "data";
  }
}

export class PaginationError extends Schema.TaggedError<
  PaginationError,
  { readonly brand: unique symbol }
>()("PaginationError", { url: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "data";
  }
}

export type RestError = RequestError | HttpError | ResponseError | PaginationError;
