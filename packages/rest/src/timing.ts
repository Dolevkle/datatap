import type { FailureKind } from "@datatap/core";

const WHOLE_SECONDS = /^\d+$/;

export const retryAfterMillis = (header: string | null, now: number) => {
  if (header === null) {
    return undefined;
  }

  const value = header.trim();

  if (WHOLE_SECONDS.test(value)) {
    return Number(value) * 1000;
  }

  const date = Date.parse(value);

  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
};

export const failureKindOfStatus = (status: number): FailureKind => {
  if (status === 401 || status === 403) {
    return "auth";
  }

  if (status === 429) {
    return "rate-limit";
  }

  return status === 408 || status >= 500 ? "transient" : "data";
};

const HINTS = new Map([
  [401, "Check the credentials in client.auth."],
  [403, "The credentials were accepted but lack access to this endpoint. Check their scopes."],
  [429, "Lower client.requestsPerSecond, raise retry.maxRetries, or run less often."],
]);

export const hintForStatus = (status: number) => HINTS.get(status);

export const nextSlot = (nextAllowedAt: number, now: number, interval: number) => {
  const start = Math.max(nextAllowedAt, now);

  return { wait: start - now, nextAllowedAt: start + interval };
};
