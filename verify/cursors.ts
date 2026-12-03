import type { CursorState } from "./report.ts";

export const START = "2026-01-01T00:00:00.000Z";

export const FIRST_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-01-01T02:04:00.000Z",
  boundary: ["[249]", "[250]"],
};

export const TOUCHED_CURSOR: CursorState = {
  field: "updated_at",
  value: "2026-06-01T00:03:00.000Z",
  boundary: ["[3]"],
};
