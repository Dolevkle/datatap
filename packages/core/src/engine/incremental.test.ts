import { describe, expect, it } from "vite-plus/test";

import { defineResource } from "../resource.ts";
import { makeCursorTracker } from "./incremental.ts";
import type { IncrementalState } from "./incremental.ts";

const record = <Fields extends object>(fields: Fields) => new Map(Object.entries(fields));

const resourceWith = (options: { primaryKey?: string; initialValue?: string | number }) =>
  defineResource({
    name: "events",
    primaryKey: options.primaryKey ?? [],
    incremental: { cursor: "updated_at", initialValue: options.initialValue },
    load: () => [],
  });

const admitAll = <Fields extends object>(
  tracker: ReturnType<typeof makeCursorTracker>,
  records: ReadonlyArray<Fields>,
) => records.map((fields) => tracker?.admit(record(fields)).kind);

describe("makeCursorTracker", () => {
  it("does nothing for resources without an incremental cursor", () => {
    const resource = defineResource({ name: "plain", load: () => [] });

    expect(makeCursorTracker(resource, undefined)).toBeUndefined();
  });

  it("keeps every record on the first run and remembers the highest cursor", () => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    expect(
      admitAll(tracker, [
        { id: 1, updated_at: "2026-01-01" },
        { id: 2, updated_at: "2026-01-03" },
        { id: 3, updated_at: "2026-01-02" },
      ]),
    ).toStrictEqual(["keep", "keep", "keep"]);
    expect(tracker?.state()).toStrictEqual({
      cursor: "updated_at",
      lastValue: "2026-01-03",
      boundary: ["[2]"],
    });
  });

  it("skips older records and boundary records it already loaded", () => {
    const stored: IncrementalState = {
      cursor: "updated_at",
      lastValue: "2026-01-03",
      boundary: ["[2]"],
    };
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), stored);

    expect(tracker?.lastValue).toBe("2026-01-03");
    expect(
      admitAll(tracker, [
        { id: 1, updated_at: "2026-01-01" },
        { id: 2, updated_at: "2026-01-03" },
        { id: 4, updated_at: "2026-01-03" },
        { id: 5, updated_at: "2026-01-04" },
      ]),
    ).toStrictEqual(["skip", "skip", "keep", "keep"]);
    expect(tracker?.state()).toStrictEqual({
      cursor: "updated_at",
      lastValue: "2026-01-04",
      boundary: ["[5]"],
    });
  });

  it("collects every key that shares the highest cursor", () => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    admitAll(tracker, [
      { id: 1, updated_at: 10 },
      { id: 2, updated_at: 10 },
    ]);

    expect(tracker?.state()?.boundary).toStrictEqual(["[1]", "[2]"]);
  });

  it("keeps the stored boundary when no newer record arrives", () => {
    const stored: IncrementalState = { cursor: "updated_at", lastValue: 10, boundary: ["[1]"] };
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), stored);

    expect(admitAll(tracker, [{ id: 1, updated_at: 10 }])).toStrictEqual(["skip"]);
    expect(tracker?.state()).toStrictEqual(stored);
  });

  it("uses a content fingerprint when there is no primary key", () => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    admitAll(tracker, [{ updated_at: 1, value: "a" }]);

    expect(tracker?.state()?.boundary[0]).toMatch(/^[\da-f]{16}$/);
  });

  it("starts from the initial value on the first run", () => {
    const tracker = makeCursorTracker(resourceWith({ initialValue: 5 }), undefined);

    expect(tracker?.lastValue).toBe(5);
    expect(admitAll(tracker, [{ updated_at: 4 }, { updated_at: 5 }])).toStrictEqual([
      "skip",
      "keep",
    ]);
  });

  it("ignores stored state for a different cursor field", () => {
    const stored: IncrementalState = { cursor: "created_at", lastValue: 99, boundary: [] };
    const tracker = makeCursorTracker(resourceWith({}), stored);

    expect(tracker?.lastValue).toBeUndefined();
  });

  it("reads nested cursor paths and converts dates", () => {
    const resource = defineResource({
      name: "nested",
      incremental: { cursor: "meta.updated" },
      load: () => [],
    });
    const tracker = makeCursorTracker(resource, undefined);

    tracker?.admit(record({ meta: { updated: new Date("2026-02-01T00:00:00.000Z") } }));

    expect(tracker?.state()?.lastValue).toBe("2026-02-01T00:00:00.000Z");
  });

  it("rejects records without a usable cursor", () => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    expect(tracker?.admit(record({ updated_at: null }))).toStrictEqual({
      kind: "invalid",
      message:
        'A record has no usable cursor "updated_at". Cursors must be strings, finite numbers or valid Dates.',
    });
  });

  it("rejects cursors that mix strings and numbers", () => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    tracker?.admit(record({ updated_at: 1 }));

    expect(tracker?.admit(record({ updated_at: "2" }))).toStrictEqual({
      kind: "invalid",
      message: 'Cursor "updated_at" mixes string and number values.',
    });
  });

  it("rejects cursors that do not match the stored cursor type", () => {
    const stored: IncrementalState = { cursor: "updated_at", lastValue: 1, boundary: [] };
    const tracker = makeCursorTracker(resourceWith({}), stored);

    expect(tracker?.admit(record({ updated_at: "x" })).kind).toBe("invalid");
  });
});
