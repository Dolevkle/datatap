import { Predicate, Schema } from "effect";

export const FailureKind = Schema.Literals([
  "auth",
  "rate-limit",
  "transient",
  "data",
  "cancelled",
  "unknown",
]);

export type FailureKind = typeof FailureKind.Type;

export interface FailureClassification {
  readonly kind: FailureKind;
  readonly hint?: string | undefined;
}

const RETRYABLE_KINDS: Readonly<Record<FailureKind, boolean>> = {
  auth: false,
  "rate-limit": true,
  transient: true,
  data: false,
  cancelled: true,
  unknown: false,
};

export const isRetryableKind = (kind: FailureKind) => RETRYABLE_KINDS[kind];

const isFailureKind = Schema.is(FailureKind);

export const classifyCause = (cause: unknown) => {
  const kind: FailureKind =
    Predicate.hasProperty(cause, "kind") && isFailureKind(cause.kind) ? cause.kind : "unknown";
  const hint =
    Predicate.hasProperty(cause, "hint") && Predicate.isString(cause.hint) ? cause.hint : undefined;

  return { kind, hint };
};

export const describeCause = (cause: unknown) =>
  Predicate.isError(cause) ? cause.message : String(cause);
