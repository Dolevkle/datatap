import type { FailureKind } from "@datatap/core";
import { Schema } from "effect";

export class DeleteKeyNeedsNonKeyColumn extends Schema.TaggedError<
  DeleteKeyNeedsNonKeyColumn,
  { readonly brand: unique symbol }
>()("DeleteKeyNeedsNonKeyColumn", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return "A delete knows only the primary-key columns of the row. Make the key function of this table's entry read only the primary-key columns, or stop marking records as deleted.";
  }
}

export class MissingKey extends Schema.TaggedError<MissingKey, { readonly brand: unique symbol }>()(
  "MissingKey",
  { table: Schema.String, message: Schema.String },
) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return "Redis stores each row under one key. Give the resource a primaryKey, or give redis() an entry for this table whose key function builds the key.";
  }
}

export class InvalidKey extends Schema.TaggedError<InvalidKey, { readonly brand: unique symbol }>()(
  "InvalidKey",
  { message: Schema.String },
) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return "A key function must return at least one part, no part may be null or undefined, and the first part must not be _datatap. Build the key only from fields that every row holds.";
  }
}
