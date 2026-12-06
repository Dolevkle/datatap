import { Predicate } from "effect";

const POSITION: unique symbol = Symbol.for("@datatap/core/position");

export interface Position {
  readonly [POSITION]: string;
}

export const position = (value: string): Position => Object.freeze({ [POSITION]: value });

export const positionOf = (item: unknown) =>
  Predicate.hasProperty(item, POSITION) ? String(item[POSITION]) : undefined;
