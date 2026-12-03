import { Predicate } from "effect";

import type { CursorValue } from "../writes.ts";
import { resource } from "../resource.ts";
import { makeCursorTracker } from "./incremental.ts";

const events = resource("events", {
  primaryKey: "id",
  cursor: { field: "cursor" },
  load: () => [],
});

type CursorInput = CursorValue | Date;

const storedFormOf = (value: CursorInput): CursorValue =>
  Predicate.isDate(value) ? value.toISOString() : value;

const recordAt = (cursor: CursorInput) => ({ id: 1, cursor });

const loadedBoundary = (() => {
  const firstRun = makeCursorTracker(events, undefined);

  firstRun?.admit(recordAt(0));

  return firstRun?.state()?.boundary ?? [];
})();

const admission = (value: CursorInput, stored: CursorInput, boundary: ReadonlyArray<string>) =>
  makeCursorTracker(events, {
    field: "cursor",
    value: storedFormOf(stored),
    boundary,
  })?.admit(recordAt(value)).kind;

export type CursorOrder = -1 | 0 | 1 | "incomparable";

export const cursorOrder = (left: CursorInput, right: CursorInput): CursorOrder => {
  const unseen = admission(left, right, []);
  const alreadyLoaded = admission(left, right, loadedBoundary);

  if (unseen === "invalid" || alreadyLoaded === "invalid") {
    return "incomparable";
  }

  if (unseen === "skip") {
    return -1;
  }

  return alreadyLoaded === "skip" ? 0 : 1;
};

export const reversed = (order: CursorOrder): CursorOrder =>
  order === "incomparable" ? order : order === 0 ? 0 : order === 1 ? -1 : 1;
