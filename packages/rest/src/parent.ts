import { Predicate } from "effect";

import type { RestRecord } from "./json.ts";

export const readField = (record: RestRecord | undefined, path: string) =>
  path
    .split(".")
    .reduce<unknown>(
      (current, segment) =>
        Predicate.isObject(current) && !Array.isArray(current) && Object.hasOwn(current, segment)
          ? current[segment]
          : undefined,
      record,
    );

const PLACEHOLDER = /\{([^{}]+)\}/g;

const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?=\/|\?|#|$)/i;

export const placeholdersOf = (path: string) =>
  [...path.matchAll(PLACEHOLDER)].map(([, field = ""]) => field);

export const describeValue = (value: unknown) => {
  if (value === undefined) {
    return "missing";
  }

  if (value === null) {
    return "null";
  }

  return Array.isArray(value) ? "an array" : "an object";
};

const segmentOf = (field: string, value: unknown) => {
  if (typeof value === "number" || typeof value === "boolean") {
    return Number.isInteger(value) && !Number.isSafeInteger(value)
      ? ({
          kind: "invalid",
          message: `{${field}} is ${String(value)}, an integer beyond the range a JavaScript number holds exactly, so it lost precision when the response was parsed. Use a string field for this placeholder`,
        } as const)
      : ({ kind: "segment", text: encodeURIComponent(String(value)) } as const);
  }

  if (value === "") {
    return {
      kind: "invalid",
      message: `{${field}} is an empty string, which would leave an empty path segment`,
    } as const;
  }

  if (typeof value === "string") {
    return value.isWellFormed()
      ? ({ kind: "segment", text: encodeURIComponent(value) } as const)
      : ({ kind: "invalid", message: `{${field}} is not well-formed text` } as const);
  }

  return {
    kind: "invalid",
    message: `{${field}} is ${describeValue(value)} in the parent record, not a string, number or boolean`,
  } as const;
};

export const fillPath = (
  path: string,
  record: RestRecord | undefined,
):
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "invalid"; readonly message: string } => {
  const segments = new Map<string, string>();

  for (const field of placeholdersOf(path)) {
    const segment = segmentOf(field, readField(record, field));

    if (segment.kind === "invalid") {
      return segment;
    }

    segments.set(field, segment.text);
  }

  const filled = path.replaceAll(PLACEHOLDER, (_, field: string) => segments.get(field) ?? "");

  return DOT_SEGMENT.test(filled) && !DOT_SEGMENT.test(path)
    ? { kind: "invalid", message: `the path "${filled}" would contain a "." or ".." segment` }
    : { kind: "path", path: filled };
};

export const includeParent = (
  record: RestRecord,
  parentName: string,
  fields: ReadonlyArray<string>,
  parent: RestRecord,
):
  | { readonly kind: "record"; readonly record: RestRecord }
  | { readonly kind: "conflict"; readonly key: string } => {
  const included = fields.map(
    (field) => [`_${parentName}_${field}`, readField(parent, field) ?? null] as const,
  );
  const conflict = included.find(([key]) => Object.hasOwn(record, key));

  return conflict === undefined
    ? { kind: "record", record: { ...record, ...Object.fromEntries(included) } }
    : { kind: "conflict", key: conflict[0] };
};
