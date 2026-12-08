import type { FailureClassification } from "@datatap/core";
import { Predicate } from "effect";

const UNREACHABLE: FailureClassification = {
  kind: "transient",
  hint: "Postgres refused, dropped or could not be reached over the connection. Check that the server is running and accepts connections, then run again.",
};

const CONFLICT: FailureClassification = {
  kind: "transient",
  hint: "Another transaction conflicted with this run. Run again.",
};

const CONNECTION_SLOTS: FailureClassification = {
  kind: "transient",
  hint: "Postgres has no free connection slots. Close other connections or raise max_connections, then run again.",
};

const REJECTED_CREDENTIALS: FailureClassification = {
  kind: "auth",
  hint: "Postgres rejected the credentials. Check the user and password in the connection string.",
};

const MISSING_PRIVILEGE: FailureClassification = {
  kind: "auth",
  hint: "The user in the connection string lacks a privilege this run needs. Grant it the privileges it needs (SELECT on the table to read it; CREATE on the schema and the table privileges to write it), or connect as another user.",
};

const REJECTED_VALUE: FailureClassification = {
  kind: "data",
  hint: "Postgres rejected a value because it does not fit its column type or a constraint. Check the records the source returns.",
};

const BY_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["57P01", UNREACHABLE],
  ["57P02", UNREACHABLE],
  ["57P03", UNREACHABLE],
  ["53300", CONNECTION_SLOTS],
  ["40001", CONFLICT],
  ["40P01", CONFLICT],
  ["42501", MISSING_PRIVILEGE],
  ["ECONNREFUSED", UNREACHABLE],
  ["ECONNRESET", UNREACHABLE],
  ["ETIMEDOUT", UNREACHABLE],
  ["EPIPE", UNREACHABLE],
  ["EAI_AGAIN", UNREACHABLE],
]);

const BY_SQLSTATE_CLASS: ReadonlyMap<string, FailureClassification> = new Map([
  ["08", UNREACHABLE],
  ["28", REJECTED_CREDENTIALS],
  ["22", REJECTED_VALUE],
  ["23", REJECTED_VALUE],
]);

const SQLSTATE_CLASS_LENGTH = 2;

export const classifyPostgresError = (error: unknown): FailureClassification | undefined => {
  if (!Predicate.hasProperty(error, "code") || !Predicate.isString(error.code)) {
    return undefined;
  }

  return (
    BY_CODE.get(error.code) ?? BY_SQLSTATE_CLASS.get(error.code.slice(0, SQLSTATE_CLASS_LENGTH))
  );
};
