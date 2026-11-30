const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.(\d{1,9}))?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

export const parseIsoTimestampMicros = (value: string): bigint | undefined => {
  const match = ISO_TIMESTAMP.exec(value);

  if (match === null) {
    return undefined;
  }

  const epochMillis = Date.parse(value);

  if (Number.isNaN(epochMillis)) {
    return undefined;
  }

  const microsWithinMilli = (match[1] ?? "").slice(3, 6).padEnd(3, "0");

  return BigInt(epochMillis) * 1000n + BigInt(microsWithinMilli);
};

export const isIsoTimestamp = (value: string) => parseIsoTimestampMicros(value) !== undefined;
