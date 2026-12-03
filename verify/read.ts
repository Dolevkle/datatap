type Guard<T> = (candidate: unknown) => candidate is T;

export const isString: Guard<string> = (candidate) => typeof candidate === "string";
export const isNumber: Guard<number> = (candidate) => typeof candidate === "number";
export const isBoolean: Guard<boolean> = (candidate) => typeof candidate === "boolean";
export const isObject: Guard<object> = (candidate) =>
  typeof candidate === "object" && candidate !== null;

export const read = <T>(guard: Guard<T>, value: unknown, ...path: ReadonlyArray<string>) => {
  let current: unknown = value;

  for (const key of path) {
    current = isObject(current) ? Object.getOwnPropertyDescriptor(current, key)?.value : undefined;
  }

  return guard(current) ? current : undefined;
};
