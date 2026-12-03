import { describe, expect, it } from "vite-plus/test";

import { failureOfResponse, nextSlot, retryAfterMillis } from "./timing.ts";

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

describe("failureOfResponse", () => {
  const credentials = "Check the credentials in the auth option of rest().";
  const scopes =
    "The credentials were accepted but lack access to this endpoint. Check their scopes.";
  const rateLimit = "Lower requestsPerSecond, raise retry.maxRetries, or run less often.";

  it.each([
    [401, {}, "auth", credentials],
    [401, { "retry-after": "1" }, "auth", credentials],
    [403, {}, "auth", scopes],
    [403, { "x-ratelimit-remaining": "1" }, "auth", scopes],
    [403, { "x-ratelimit-remaining": "0" }, "rate-limit", rateLimit],
    [403, { "retry-after": "60" }, "rate-limit", rateLimit],
    [429, {}, "rate-limit", rateLimit],
    [408, {}, "transient", undefined],
    [500, { "retry-after": "1" }, "transient", undefined],
    [499, {}, "data", undefined],
    [400, { "x-ratelimit-remaining": "0" }, "data", undefined],
  ])("classifies %i with headers %o as %s", (status, headers, kind, hint) => {
    expect(failureOfResponse(status, new Headers(headers))).toStrictEqual({ kind, hint });
  });
});

describe("nextSlot", () => {
  it("lets the first request through and spaces the next ones", () => {
    expect(nextSlot(0, 1000, 250)).toStrictEqual({ wait: 0, nextAllowedAt: 1250 });
    expect(nextSlot(1250, 1100, 250)).toStrictEqual({ wait: 150, nextAllowedAt: 1500 });
  });
});
