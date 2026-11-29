import { Predicate } from "effect";

/** A JSON value, as returned by `response.json()` after validation. */
export type JsonValue = null | number | boolean | string | ReadonlyArray<JsonValue> | JsonObject;

/** A JSON object. Records from REST APIs have this shape. */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** What `map` returns. Fields that are `undefined` are stored as `NULL`. */
export interface MappedRecord {
  readonly [key: string]: JsonValue | undefined;
}

export type Selection =
  | { readonly kind: "records"; readonly records: ReadonlyArray<JsonObject> }
  | { readonly kind: "invalid"; readonly message: string };

const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value);

const isJsonArray = (value: JsonValue | undefined): value is ReadonlyArray<JsonValue> =>
  Array.isArray(value);

/** Reads a dot-separated path such as `"user.login"`, returning `undefined` when any step is missing. */
export const readPath = (value: JsonValue, path: string) =>
  path
    .split(".")
    .reduce<JsonValue | undefined>(
      (current, segment) => (isJsonObject(current) ? current[segment] : undefined),
      value,
    );

const fromArray = (items: ReadonlyArray<JsonValue>, where: string): Selection =>
  items.every(isJsonObject)
    ? { kind: "records", records: items }
    : { kind: "invalid", message: `${where} contains items that are not JSON objects.` };

const selectAt = (body: JsonValue, dataPath: string): Selection => {
  const target = readPath(body, dataPath);

  if (target === undefined || target === null) {
    return { kind: "records", records: [] };
  }

  if (isJsonArray(target)) {
    return fromArray(target, `The response at "${dataPath}"`);
  }

  return isJsonObject(target)
    ? { kind: "records", records: [target] }
    : { kind: "invalid", message: `The response at "${dataPath}" is not an object or an array.` };
};

export const selectRecords = (body: JsonValue, dataPath: string | undefined): Selection => {
  if (dataPath !== undefined) {
    return selectAt(body, dataPath);
  }

  if (isJsonArray(body)) {
    return fromArray(body, "The response");
  }

  if (!isJsonObject(body)) {
    return { kind: "invalid", message: "The response is not a JSON object or array." };
  }

  const firstArray = Object.entries(body).find(([, value]) => isJsonArray(value));

  return firstArray === undefined
    ? { kind: "records", records: [body] }
    : selectAt(body, firstArray[0]);
};
