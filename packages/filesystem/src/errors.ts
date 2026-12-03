import type { FailureKind } from "@datatap/core";
import { Schema } from "effect";

export class StateConflict extends Schema.TaggedError<
  StateConflict,
  { readonly brand: unique symbol }
>()("StateConflict", { key: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "Another run committed the same resource of this pipeline while this run was loading it. The files this run wrote were removed. Run again, and do not run one resource of a pipeline twice at the same time.";
  }
}

export class StateLocked extends Schema.TaggedError<
  StateLocked,
  { readonly brand: unique symbol }
>()("StateLocked", { key: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "Another run is writing the pipeline state, or a run stopped while it held the lock. The files this run wrote were removed. Run again; if no run is active, delete the .lock file next to the state file.";
  }
}

export class MergeNotSupported extends Schema.TaggedError<
  MergeNotSupported,
  { readonly brand: unique symbol }
>()("MergeNotSupported", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return 'The filesystem destination writes files and cannot update rows in place. Use write: "append" or write: "replace" for this resource, or a database destination such as datatap/postgres.';
  }
}

export class UnwritableValue extends Schema.TaggedError<
  UnwritableValue,
  { readonly brand: unique symbol }
>()("UnwritableValue", { table: Schema.String, column: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return "A row holds a value that its column's type cannot store. Convert the value in the resource's map so that every row gives the column the same type.";
  }
}

export class InvalidStateObject extends Schema.TaggedError<
  InvalidStateObject,
  { readonly brand: unique symbol }
>()("InvalidStateObject", { key: Schema.String, message: Schema.String, cause: Schema.Defect() }) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return "The state object is not one datatap wrote. Restore it from a backup, or delete it to load every resource again from the start.";
  }
}
