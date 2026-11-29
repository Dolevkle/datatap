import { Predicate } from "effect";

import type { Row } from "../destination.ts";
import { nestedIdentifier, normalizeIdentifier } from "./naming.ts";
import type { ColumnType } from "./types.ts";

export type FieldValue = Row[string];

export type Field =
  | { readonly kind: "value"; readonly type: ColumnType; readonly value: Exclude<FieldValue, null> }
  | { readonly kind: "null" }
  | { readonly kind: "unsupported"; readonly description: string };

const MAX_NESTING_DEPTH = 5;

const NULL_FIELD: Field = { kind: "null" };

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

const classifyString = (value: string): Field =>
  ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))
    ? { kind: "value", type: "timestamp", value }
    : { kind: "value", type: "text", value };

const toJson = (value: unknown): Field => {
  try {
    return {
      kind: "value",
      type: "json",
      value: JSON.stringify(value, (_key, nested: unknown) =>
        Predicate.isBigInt(nested) ? nested.toString() : nested,
      ),
    };
  } catch {
    return { kind: "unsupported", description: "a value that cannot be serialized to JSON" };
  }
};

const classifyNumber = (value: number): Field => {
  if (!Number.isFinite(value)) {
    return NULL_FIELD;
  }

  return { kind: "value", type: Number.isSafeInteger(value) ? "bigint" : "double", value };
};

const classifyDate = (value: Date): Field =>
  Number.isNaN(value.getTime())
    ? { kind: "unsupported", description: "an invalid Date" }
    : { kind: "value", type: "timestamp", value: value.toISOString() };

const classify = (value: unknown): Field => {
  if (Predicate.isNullish(value)) {
    return NULL_FIELD;
  }

  if (Predicate.isString(value)) {
    return classifyString(value);
  }

  if (Predicate.isBoolean(value)) {
    return { kind: "value", type: "bool", value };
  }

  if (Predicate.isNumber(value)) {
    return classifyNumber(value);
  }

  if (Predicate.isBigInt(value)) {
    return { kind: "value", type: "bigint", value };
  }

  if (Predicate.isDate(value)) {
    return classifyDate(value);
  }

  if (Array.isArray(value) || Predicate.isObject(value)) {
    return toJson(value);
  }

  return { kind: "unsupported", description: `a value of type ${typeof value}` };
};

export function* flattenFields(
  fields: Iterable<readonly [string, unknown]>,
  prefix = "",
  depth = 0,
): Generator<readonly [string, Field]> {
  for (const [key, value] of fields) {
    const column = prefix === "" ? normalizeIdentifier(key) : nestedIdentifier(prefix, key);
    const isNested =
      Predicate.isObject(value) && !Predicate.isDate(value) && depth < MAX_NESTING_DEPTH;

    if (isNested) {
      yield* flattenFields(Object.entries(value), column, depth + 1);
    } else {
      yield [column, classify(value)];
    }
  }
}
