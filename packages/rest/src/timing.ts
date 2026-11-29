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

export const isRetryableStatus = (status: number) =>
  status === 408 || status === 429 || status >= 500;

export const nextSlot = (nextAllowedAt: number, now: number, interval: number) => {
  const start = Math.max(nextAllowedAt, now);

  return { wait: start - now, nextAllowedAt: start + interval };
};
