import { Schema } from "effect";

const SourceFailureKind = Schema.Literals([
  "auth",
  "rate-limit",
  "transient",
  "data",
  "cancelled",
  "unknown",
]);

export class SqlReadError extends Schema.TaggedError<
  SqlReadError,
  { readonly brand: unique symbol }
>()("SqlReadError", {
  source: Schema.String,
  table: Schema.String,
  message: Schema.String,
  kind: SourceFailureKind,
  hint: Schema.UndefinedOr(Schema.String),
  cause: Schema.Defect(),
}) {}
