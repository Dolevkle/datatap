import type { FailureClassification } from "@datatap/core";
import { Predicate } from "effect";

const SQLITE_READONLY = 8;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_TOOBIG = 18;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISMATCH = 20;
const SQLITE_RANGE = 25;

const PRIMARY_CODE_MASK = 0xff;

const WRITE_LOCK_HELD: FailureClassification = {
  kind: "transient",
  hint: "Another connection holds the write lock on the database file. The destination waits for it for busyTimeoutMs (5000 by default). Raise busyTimeoutMs in sqlite({ ... }) or run again later.",
};

const TABLE_LOCKED: FailureClassification = {
  kind: "transient",
  hint: "A table of the database is locked by another statement or connection. Run again once it is free.",
};

const NOT_WRITABLE: FailureClassification = {
  kind: "auth",
  hint: "SQLite cannot write to the database file or its directory. Check their permissions, and that the connection is not opened read-only.",
};

const REJECTED_VALUE: FailureClassification = {
  kind: "data",
  hint: "SQLite rejected a value because it breaks a constraint or does not fit its column. Check the records the source returns.",
};

const BY_PRIMARY_CODE: ReadonlyMap<number, FailureClassification> = new Map([
  [SQLITE_BUSY, WRITE_LOCK_HELD],
  [SQLITE_LOCKED, TABLE_LOCKED],
  [SQLITE_READONLY, NOT_WRITABLE],
  [SQLITE_CONSTRAINT, REJECTED_VALUE],
  [SQLITE_MISMATCH, REJECTED_VALUE],
  [SQLITE_TOOBIG, REJECTED_VALUE],
  [SQLITE_RANGE, REJECTED_VALUE],
]);

const primaryCodeOf = (error: unknown) =>
  Predicate.hasProperty(error, "errcode") && Predicate.isNumber(error.errcode)
    ? error.errcode & PRIMARY_CODE_MASK
    : undefined;

export const isBusy = (error: unknown) => primaryCodeOf(error) === SQLITE_BUSY;

export const classifySqliteError = (error: unknown): FailureClassification | undefined => {
  const code = primaryCodeOf(error);

  return code === undefined ? undefined : BY_PRIMARY_CODE.get(code);
};
