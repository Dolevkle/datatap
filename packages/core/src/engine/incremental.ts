import { Predicate } from "effect";

import type { IncrementalValue, Resource } from "../resource.ts";
import { parseIsoTimestampMicros } from "../schema/timestamp.ts";
import type { DataRecord } from "../schema/types.ts";
import { canonicalJson, fingerprint } from "./fingerprint.ts";

export interface IncrementalState {
  readonly cursor: string;
  readonly lastValue: IncrementalValue;
  readonly boundary: ReadonlyArray<string>;
}

type Admission =
  | { readonly kind: "keep" }
  | { readonly kind: "skip" }
  | { readonly kind: "invalid"; readonly message: string };

export interface CursorTracker {
  readonly lastValue: IncrementalValue | undefined;
  readonly admit: (record: DataRecord) => Admission;
  readonly state: () => IncrementalState | undefined;
}

interface Boundary {
  readonly value: IncrementalValue;
  readonly keys: Set<string>;
}

const KEEP: Admission = { kind: "keep" };
const SKIP: Admission = { kind: "skip" };

const readPath = (record: DataRecord, path: string) => {
  const [field = "", ...nested] = path.split(".");

  return nested.reduce<unknown>(
    (current, segment) => (Predicate.isObject(current) ? current[segment] : undefined),
    record.get(field),
  );
};

const toIncrementalValue = (value: unknown): IncrementalValue | undefined => {
  if (Predicate.isString(value)) {
    return value;
  }

  if (Predicate.isNumber(value) && Number.isFinite(value)) {
    return value;
  }

  if (Predicate.isDate(value) && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }

  return undefined;
};

type Order = -1 | 0 | 1;

const orderOf = <T extends string | number | bigint>(left: T, right: T): Order => {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

const CANONICAL_DECIMAL = /^(-?(?:0|[1-9]\d*))(?:\.(\d+))?$/;

const compareDecimals = (left: RegExpExecArray, right: RegExpExecArray): Order => {
  const [, leftInteger = "", leftFraction = ""] = left;
  const [, rightInteger = "", rightFraction = ""] = right;
  const scale = Math.max(leftFraction.length, rightFraction.length);
  const scaled = (integer: string, fraction: string) =>
    BigInt(integer + fraction.padEnd(scale, "0"));

  return orderOf(scaled(leftInteger, leftFraction), scaled(rightInteger, rightFraction));
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const ZONELESS_ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/i;

const instantMicrosReadingUtc = (value: string) => {
  if (ISO_DATE.test(value)) {
    return parseIsoTimestampMicros(`${value}T00:00:00Z`);
  }

  return parseIsoTimestampMicros(ZONELESS_ISO_DATE_TIME.test(value) ? `${value}Z` : value);
};

type StringCursor =
  | { readonly kind: "text"; readonly rank: 0; readonly text: string }
  | { readonly kind: "decimal"; readonly rank: 1; readonly match: RegExpExecArray }
  | { readonly kind: "timestamp"; readonly rank: 2; readonly micros: bigint };

const classify = (value: string): StringCursor => {
  const micros = instantMicrosReadingUtc(value);

  if (micros !== undefined) {
    return { kind: "timestamp", rank: 2, micros };
  }

  const match = CANONICAL_DECIMAL.exec(value);

  return match === null
    ? { kind: "text", rank: 0, text: value }
    : { kind: "decimal", rank: 1, match };
};

const compareStrings = (left: string, right: string): Order => {
  const leftCursor = classify(left);
  const rightCursor = classify(right);

  if (leftCursor.kind === "decimal" && rightCursor.kind === "decimal") {
    return compareDecimals(leftCursor.match, rightCursor.match);
  }

  if (leftCursor.kind === "timestamp" && rightCursor.kind === "timestamp") {
    return orderOf(leftCursor.micros, rightCursor.micros);
  }

  if (leftCursor.kind === "text" && rightCursor.kind === "text") {
    return orderOf(leftCursor.text, rightCursor.text);
  }

  return orderOf(leftCursor.rank, rightCursor.rank);
};

const compare = (left: IncrementalValue, right: IncrementalValue): Order | undefined => {
  if (Predicate.isNumber(left) && Predicate.isNumber(right)) {
    return orderOf(left, right);
  }

  if (Predicate.isString(left) && Predicate.isString(right)) {
    return compareStrings(left, right);
  }

  return undefined;
};

const startingBoundary = (
  incremental: NonNullable<Resource["incremental"]>,
  stored: IncrementalState | undefined,
): Boundary | undefined => {
  if (stored?.cursor === incremental.field) {
    return { value: stored.lastValue, keys: new Set(stored.boundary) };
  }

  return incremental.start === undefined
    ? undefined
    : { value: incremental.start, keys: new Set() };
};

export const makeCursorTracker = (
  resource: Resource,
  stored: IncrementalState | undefined,
): CursorTracker | undefined => {
  const { incremental } = resource;

  if (incremental === undefined) {
    return undefined;
  }

  const start = startingBoundary(incremental, stored);
  let high = start === undefined ? undefined : { value: start.value, keys: new Set(start.keys) };

  const keyOf = (record: DataRecord) =>
    resource.primaryKey.length > 0
      ? canonicalJson(resource.primaryKey.map((key) => readPath(record, key)))
      : fingerprint(record);

  const mismatch = (value: IncrementalValue, other: IncrementalValue): Admission => ({
    kind: "invalid",
    message: `Incremental field "${incremental.field}" mixes ${typeof value} and ${typeof other} values.`,
  });

  const admit = (record: DataRecord): Admission => {
    const value = toIncrementalValue(readPath(record, incremental.field));

    if (value === undefined) {
      return {
        kind: "invalid",
        message: `A record has no usable value in incremental field "${incremental.field}". It must be a string, a finite number or a valid Date.`,
      };
    }

    let key: string | undefined;
    const recordKey = () => {
      key ??= keyOf(record);

      return key;
    };

    if (start !== undefined) {
      const order = compare(value, start.value);

      if (order === undefined) {
        return mismatch(value, start.value);
      }

      if (order < 0 || (order === 0 && start.keys.has(recordKey()))) {
        return SKIP;
      }
    }

    if (high === undefined) {
      high = { value, keys: new Set([recordKey()]) };

      return KEEP;
    }

    const order = compare(value, high.value);

    if (order === undefined) {
      return mismatch(value, high.value);
    }

    if (order > 0) {
      high = { value, keys: new Set([recordKey()]) };
    } else if (order === 0) {
      high.keys.add(recordKey());
    }

    return KEEP;
  };

  return {
    lastValue: start?.value,
    admit,
    state: () =>
      high === undefined
        ? undefined
        : { cursor: incremental.field, lastValue: high.value, boundary: [...high.keys] },
  };
};
