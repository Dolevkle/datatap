const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):\d{2}(?::\d{2}(?:\.(\d{1,9}))?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const isLeapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

const daysInMonth = (year: number, month: number) =>
  month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);

const isCalendarDateTime = (year: number, month: number, day: number, hour: number) =>
  day >= 1 && day <= daysInMonth(year, month) && hour <= 23;

export const parseIsoTimestampMicros = (value: string): bigint | undefined => {
  const match = ISO_TIMESTAMP.exec(value);

  if (
    match === null ||
    !isCalendarDateTime(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]))
  ) {
    return undefined;
  }

  const epochMillis = Date.parse(value);

  if (Number.isNaN(epochMillis)) {
    return undefined;
  }

  const microsWithinMilli = (match[5] ?? "").slice(3, 6).padEnd(3, "0");

  return BigInt(epochMillis) * 1000n + BigInt(microsWithinMilli);
};

export const isIsoTimestamp = (value: string) => parseIsoTimestampMicros(value) !== undefined;
