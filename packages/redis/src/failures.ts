import type { FailureClassification, FailureKind } from "@datatap/core";
import { Predicate, Schema } from "effect";

export class StateConflict extends Schema.TaggedError<
  StateConflict,
  { readonly brand: unique symbol }
>()("StateConflict", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "Another run committed the same table while this run was loading it. The rows this run staged were removed. Run again, and do not load one table from two runs at the same time.";
  }
}

export class StagedRowsExpired extends Schema.TaggedError<
  StagedRowsExpired,
  { readonly brand: unique symbol }
>()("StagedRowsExpired", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "The rows this run staged were gone before it committed, so nothing was written. Redis removes staged rows one hour after the last batch, and an eviction policy that is not noeviction or volatile can remove them sooner. Run again.";
  }
}

export class CommitOutcomeUnknown extends Schema.TaggedError<
  CommitOutcomeUnknown,
  { readonly brand: unique symbol }
>()("CommitOutcomeUnknown", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "Redis did not confirm this commit, so it either landed in full or not at all. The rows and the state agree in both cases. Run again: the next run continues from the state that is stored.";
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

const UNREACHABLE: FailureClassification = {
  kind: "transient",
  hint: "Redis refused, dropped or did not answer the connection. Check that the server is running and reachable, then run again.",
};

const UNAVAILABLE: FailureClassification = {
  kind: "transient",
  hint: "Redis is loading its data, is busy with a script, is out of memory or is read-only for now. Run again.",
};

const REJECTED: FailureClassification = {
  kind: "auth",
  hint: "Redis rejected the credentials, or the user lacks a permission. datatap needs EVAL, GET, SET, UNLINK, DEL and the hash and sorted set commands on the keys under the key prefix.",
};

const BY_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["ECONNREFUSED", UNREACHABLE],
  ["ECONNRESET", UNREACHABLE],
  ["ETIMEDOUT", UNREACHABLE],
  ["EPIPE", UNREACHABLE],
  ["EAI_AGAIN", UNREACHABLE],
]);

const BY_REPLY: ReadonlyMap<string, FailureClassification> = new Map([
  ["NOAUTH", REJECTED],
  ["WRONGPASS", REJECTED],
  ["NOPERM", REJECTED],
  ["LOADING", UNAVAILABLE],
  ["BUSY", UNAVAILABLE],
  ["OOM", UNAVAILABLE],
  ["READONLY", UNAVAILABLE],
  ["MASTERDOWN", UNAVAILABLE],
  ["CLUSTERDOWN", UNAVAILABLE],
  ["TRYAGAIN", UNAVAILABLE],
]);

const REPLY_CODE = /^[A-Z]+/;

export const classifyRedisError = (error: unknown): FailureClassification | undefined => {
  if (Predicate.hasProperty(error, "code") && Predicate.isString(error.code)) {
    return BY_CODE.get(error.code);
  }

  return Predicate.isError(error)
    ? BY_REPLY.get(REPLY_CODE.exec(error.message)?.[0] ?? "")
    : undefined;
};
