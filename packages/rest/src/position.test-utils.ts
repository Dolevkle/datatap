import { Predicate } from "effect";

const POSITION = Symbol.for("@datatap/core/position");

export const positionValueOf = (item: unknown) =>
  Predicate.hasProperty(item, POSITION) ? String(item[POSITION]) : undefined;

export const withoutPositions = (items: ReadonlyArray<object>) =>
  items.filter((item) => positionValueOf(item) === undefined);
