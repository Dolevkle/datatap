import { describe, expect, it } from "vite-plus/test";

import { isRetryableStatus, nextSlot, retryAfterMillis } from "./timing.ts";

describe("retryAfterMillis", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");

  it("reads whole seconds", () => {
    expect(retryAfterMillis(" 3 ", now)).toBe(3000);
  });

  it("reads HTTP dates relative to now and never goes negative", () => {
    expect(retryAfterMillis("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000);
    expect(retryAfterMillis("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
  });

  it("ignores missing and unreadable values", () => {
    expect(retryAfterMillis(null, now)).toBeUndefined();
    expect(retryAfterMillis("soon", now)).toBeUndefined();
  });
});

describe("isRetryableStatus", () => {
  it.each([
    [408, true],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [404, false],
  ])("treats %i as retryable: %s", (status, expected) => {
    expect(isRetryableStatus(status)).toBe(expected);
  });
});

describe("nextSlot", () => {
  it("lets the first request through and spaces the next ones", () => {
    expect(nextSlot(0, 1000, 250)).toStrictEqual({ wait: 0, nextAllowedAt: 1250 });
    expect(nextSlot(1250, 1100, 250)).toStrictEqual({ wait: 150, nextAllowedAt: 1500 });
  });
});
