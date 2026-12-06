import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { positionValueOf } from "./position.test-utils.ts";
import { rest } from "./rest.ts";
import type { RestResource } from "./types.ts";
import type { WindowOptions } from "./window.ts";

listenDuringTests();

const API = "https://api.example.com";

const VALID: WindowOptions = {
  from: "created_gte",
  to: "created_lt",
  start: "2024-01-01T00:00:00Z",
  size: { days: 1 },
};

const Mistake = Schema.Literals([
  "same-params",
  "empty-from",
  "empty-to",
  "unparseable-start",
  "impossible-calendar-start",
  "zoneless-start",
  "garbage-numeric-start",
  "invalid-date-start",
  "zero-size",
  "overflow-size",
  "fractional-days",
  "negative-hours",
]);

const mistaken = (mistake: typeof Mistake.Type): WindowOptions => {
  switch (mistake) {
    case "same-params": {
      return { ...VALID, to: VALID.from };
    }
    case "empty-from": {
      return { ...VALID, from: "" };
    }
    case "empty-to": {
      return { ...VALID, to: "" };
    }
    case "unparseable-start": {
      return { ...VALID, start: "last tuesday" };
    }
    case "impossible-calendar-start": {
      return { ...VALID, start: "2026-02-30T00:00:00Z" };
    }
    case "zoneless-start": {
      return { ...VALID, start: "2026-12-04T00:00:00" };
    }
    case "garbage-numeric-start": {
      return { ...VALID, start: "foo 2025" };
    }
    case "invalid-date-start": {
      return { ...VALID, start: new Date(Number.NaN) };
    }
    case "zero-size": {
      return { ...VALID, size: { days: 0, hours: 0 } };
    }
    case "overflow-size": {
      return { ...VALID, size: { days: 200_000_000 } };
    }
    case "fractional-days": {
      return { ...VALID, size: { days: 1.5 } };
    }
    case "negative-hours": {
      return { ...VALID, size: { days: 1, hours: -1 } };
    }
  }
};

describe("rest().resource() with a window", () => {
  it.effect.prop(
    "throws a TypeError that names the resource for a window it cannot use",
    [Mistake],
    ([mistake]) =>
      Effect.sync(() => {
        expect(() =>
          rest({ baseUrl: API }).resource("charges", { window: mistaken(mistake) }),
        ).toThrow(new RegExp(`TypeError|Resource "charges"`));
        expect(() =>
          rest({ baseUrl: API }).resource("charges", { window: mistaken(mistake) }),
        ).toThrow(TypeError);
      }),
  );

  it("accepts ISO strings with offsets and leap days for window.start and rejects non-leap Feb 29", () => {
    const api = rest({ baseUrl: API });

    expect(() =>
      api.resource("charges", { window: { ...VALID, start: "2024-01-01T02:00:00+02:00" } }),
    ).not.toThrow();
    expect(() =>
      api.resource("charges", { window: { ...VALID, start: "2024-02-29T00:00:00Z" } }),
    ).not.toThrow();
    expect(() =>
      api.resource("charges", { window: { ...VALID, start: "2026-02-29T00:00:00Z" } }),
    ).toThrow(TypeError);
  });

  it("throws a TypeError for a window on a dependent resource", () => {
    const api = rest({ baseUrl: API });
    const parents = api.resource("parents");

    expect(() =>
      api.resource(
        "items",
        Object.fromEntries([
          ["path", "parents/{id}/items"],
          ["parent", parents],
          ["window", VALID],
        ]),
      ),
    ).toThrow(/window and a parent/);
  });
});

const collectWith = async (resource: RestResource, resumeFrom: string) => {
  const positions: Array<string> = [];
  const pages: Array<unknown> = [];

  try {
    for await (const item of resource.load({
      lastValue: undefined,
      resumeFrom,
      signal: new AbortController().signal,
      setEstimatedTotal: () => undefined,
    })) {
      const value = positionValueOf(item);

      if (value === undefined) {
        pages.push(item);
      } else {
        positions.push(value);
      }
    }

    return { error: undefined, pages, positions };
  } catch (error) {
    return { error, pages, positions };
  }
};

const loadWith = async (resumeFrom: string) =>
  (await collectWith(rest({ baseUrl: API }).resource("charges", { window: VALID }), resumeFrom))
    .error;

const Unusable = Schema.Literals([
  "single-stream",
  "text",
  "future-version",
  "other-resource",
  "other-resource-method",
  "changed-start",
  "changed-size",
  "unparseable-end",
  "non-canonical-end",
  "end-before-start",
  "non-canonical-done-before",
  "done-before-before-start",
  "done-before-at-end",
  "unaligned-done-before",
  "empty-windows",
  "unknown-window",
  "non-iso-window-key",
  "before-start-window-key",
  "before-done-before-window-key",
  "at-end-window-key",
  "after-end-window-key",
  "other-method",
  "credentials-url",
]);

const DAY_MS = 86_400_000;

type StoredWindowEntry =
  | "done"
  | {
      readonly method: string;
      readonly url: string;
      readonly body?: Readonly<Record<string, never>>;
    };

interface WindowPosition {
  readonly windows: Readonly<Record<string, StoredWindowEntry>>;
  readonly resource?: string;
  readonly resourceMethod?: "GET" | "POST";
  readonly start?: string;
  readonly stepMs?: number;
  readonly version?: number;
  readonly end?: string;
  readonly doneBefore?: string;
}

const windowPosition = ({
  windows,
  resource = "charges",
  resourceMethod = "GET",
  start = "2024-01-01T00:00:00.000Z",
  stepMs = DAY_MS,
  version = 1,
  end = "2024-01-03T00:00:00.000Z",
  doneBefore = start,
}: WindowPosition) =>
  JSON.stringify({ version, resource, resourceMethod, start, stepMs, end, doneBefore, windows });

const reasonOf = (unusable: typeof Unusable.Type) => {
  switch (unusable) {
    case "single-stream":
    case "text":
    case "future-version": {
      return "not a window position";
    }
    case "other-resource": {
      return 'written by resource "other"';
    }
    case "other-resource-method": {
      return "written for POST requests but the resource sends GET";
    }
    case "changed-start":
    case "changed-size":
    case "unknown-window":
    case "non-iso-window-key":
    case "before-start-window-key":
    case "before-done-before-window-key":
    case "at-end-window-key":
    case "after-end-window-key": {
      return "window option changed";
    }
    case "unparseable-end":
    case "non-canonical-end":
    case "end-before-start": {
      return "valid end time";
    }
    case "non-canonical-done-before":
    case "done-before-before-start":
    case "done-before-at-end":
    case "unaligned-done-before": {
      return "valid window watermark";
    }
    case "empty-windows": {
      return "no started windows";
    }
    case "other-method": {
      return "it is a POST request but the resource sends GET";
    }
    case "credentials-url": {
      return "its URL";
    }
  }
};

const positionOf = (unusable: typeof Unusable.Type) => {
  const request = { method: "GET", url: `${API}/charges?created_gte=1` };
  const doneFirst = {
    "2024-01-01T00:00:00.000Z": "done",
  } satisfies Readonly<Record<string, StoredWindowEntry>>;

  switch (unusable) {
    case "single-stream": {
      return JSON.stringify({
        version: 1,
        resource: "charges",
        resourceMethod: "GET",
        ...request,
      });
    }
    case "text": {
      return "not json";
    }
    case "future-version": {
      return windowPosition({ windows: doneFirst, version: 2 });
    }
    case "other-resource": {
      return windowPosition({ windows: doneFirst, resource: "other" });
    }
    case "other-resource-method": {
      return windowPosition({ windows: doneFirst, resourceMethod: "POST" });
    }
    case "changed-start": {
      return windowPosition({ windows: doneFirst, start: "2023-12-31T00:00:00.000Z" });
    }
    case "changed-size": {
      return windowPosition({ windows: doneFirst, stepMs: 2 * DAY_MS });
    }
    case "unparseable-end": {
      return windowPosition({ windows: doneFirst, end: "yesterday" });
    }
    case "non-canonical-end": {
      return windowPosition({ windows: doneFirst, end: "foo 2025" });
    }
    case "end-before-start": {
      return windowPosition({ windows: doneFirst, end: "2024-01-01T00:00:00.000Z" });
    }
    case "non-canonical-done-before": {
      return windowPosition({ windows: {}, doneBefore: "foo 2025" });
    }
    case "done-before-before-start": {
      return windowPosition({ windows: {}, doneBefore: "2023-12-31T00:00:00.000Z" });
    }
    case "done-before-at-end": {
      return windowPosition({ windows: {}, doneBefore: "2024-01-03T00:00:00.000Z" });
    }
    case "unaligned-done-before": {
      return windowPosition({ windows: {}, doneBefore: "2024-01-01T12:00:00.000Z" });
    }
    case "empty-windows": {
      return windowPosition({ windows: {} });
    }
    case "unknown-window": {
      return windowPosition({ windows: { "2024-01-01T12:00:00.000Z": "done" } });
    }
    case "non-iso-window-key": {
      return windowPosition({ windows: { "not-a-date": "done" } });
    }
    case "before-start-window-key": {
      return windowPosition({ windows: { "2023-12-31T00:00:00.000Z": "done" } });
    }
    case "before-done-before-window-key": {
      return windowPosition({
        doneBefore: "2024-01-02T00:00:00.000Z",
        windows: { "2024-01-01T00:00:00.000Z": "done" },
      });
    }
    case "at-end-window-key": {
      return windowPosition({ windows: { "2024-01-03T00:00:00.000Z": "done" } });
    }
    case "after-end-window-key": {
      return windowPosition({ windows: { "2024-01-04T00:00:00.000Z": "done" } });
    }
    case "other-method": {
      return windowPosition({
        windows: {
          "2024-01-01T00:00:00.000Z": { method: "POST", url: request.url, body: {} },
        },
      });
    }
    case "credentials-url": {
      return windowPosition({
        windows: {
          "2024-01-01T00:00:00.000Z": {
            method: "GET",
            url: "https://user:pw@api.example.com/charges",
          },
        },
      });
    }
  }
};

describe("a windowed rest resource handed a position it cannot use", () => {
  it.effect.prop(
    "fails as a data error that says to run with restart: true, before it sends any request",
    [Unusable],
    ([unusable]) =>
      Effect.promise(async () => {
        const requests: Array<string> = [];

        server.resetHandlers(
          http.all("*", ({ request }) => {
            requests.push(request.url);

            return HttpResponse.json([]);
          }),
        );

        expect(await loadWith(positionOf(unusable))).toMatchObject({
          _tag: "ResponseError",
          kind: "data",
          message: expect.stringContaining("restart: true"),
        });
        expect(await loadWith(positionOf(unusable))).toMatchObject({
          message: expect.stringContaining(reasonOf(unusable)),
        });
        expect(requests).toStrictEqual([]);
      }),
    { arbitrary: { runs: 300 } },
  );

  it("skips done windows, resumes started ones, omits empty pages and emits no position after the last window finishes", async () => {
    const requests: Array<string> = [];
    const second = "2024-01-02T00:00:00.000Z";
    const third = "2024-01-03T00:00:00.000Z";
    const end = "2024-01-04T00:00:00.000Z";
    const thirdFirst = `${API}/charges?created_gte=2024-01-03T00%3A00%3A00.000Z&created_lt=2024-01-04T00%3A00%3A00.000Z`;

    server.resetHandlers(
      http.all("*", ({ request }) => {
        requests.push(request.url);

        if (request.url === thirdFirst) {
          return HttpResponse.json({
            items: [{ id: 1 }],
            next: `${API}/charges?page=8`,
          });
        }

        return HttpResponse.json({ items: [], next: null });
      }),
    );

    const result = await collectWith(
      rest({ baseUrl: API }).resource("charges", {
        dataPath: "items",
        paginate: { type: "next-url", path: "next" },
        window: VALID,
      }),
      windowPosition({
        end,
        doneBefore: second,
        windows: {
          [second]: { method: "GET", url: `${API}/charges?page=7` },
        },
      }),
    );

    expect(result).toStrictEqual({
      error: undefined,
      pages: [[{ id: 1 }]],
      positions: [
        windowPosition({
          end,
          doneBefore: third,
          windows: {},
        }),
        windowPosition({
          end,
          doneBefore: third,
          windows: {
            [third]: { method: "GET", url: `${API}/charges?page=8` },
          },
        }),
      ],
    });
    expect(requests).toStrictEqual([`${API}/charges?page=7`, thirdFirst, `${API}/charges?page=8`]);
  });

  it("refuses a cross-origin POST request stored in a windowed position before sending anything", async () => {
    const requests: Array<string> = [];

    server.resetHandlers(
      http.all("*", ({ request }) => {
        requests.push(request.url);

        return HttpResponse.json([]);
      }),
    );

    const { error } = await collectWith(
      rest({ baseUrl: API }).resource("charges", { method: "POST", window: VALID }),
      windowPosition({
        resourceMethod: "POST",
        windows: {
          "2024-01-01T00:00:00.000Z": {
            method: "POST",
            url: "https://other.example.com/charges",
            body: {},
          },
        },
      }),
    );

    expect(error).toMatchObject({
      _tag: "ResponseError",
      kind: "data",
      message: expect.stringContaining("another origin"),
    });
    expect(requests).toStrictEqual([]);
  });

  it("refuses a GET windowed position when the resource switched to POST and validates far-future end without OOM", async () => {
    const requests: Array<string> = [];

    server.resetHandlers(
      http.all("*", ({ request }) => {
        requests.push(request.url);

        return HttpResponse.json([]);
      }),
    );

    const switched = await collectWith(
      rest({ baseUrl: API }).resource("charges", { method: "POST", window: VALID }),
      windowPosition({
        resourceMethod: "GET",
        windows: {
          "2024-01-01T00:00:00.000Z": { method: "GET", url: `${API}/charges?page=2` },
        },
      }),
    );
    const farFutureBadKey = await collectWith(
      rest({ baseUrl: API }).resource("charges", { window: { ...VALID, size: { hours: 1 } } }),
      windowPosition({
        stepMs: 3_600_000,
        end: "9999-12-31T00:00:00.000Z",
        windows: { "2024-01-01T00:30:00.000Z": "done" },
      }),
    );

    expect(switched.error).toMatchObject({
      _tag: "ResponseError",
      kind: "data",
      message: expect.stringContaining("written for GET requests"),
    });
    expect(farFutureBadKey.error).toMatchObject({
      _tag: "ResponseError",
      kind: "data",
      message: expect.stringContaining("window option changed"),
    });
    expect(requests).toStrictEqual([]);
  });
});
