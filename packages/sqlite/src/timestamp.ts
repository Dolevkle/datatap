const ISO_TIMESTAMP_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/i;

const FRACTION_DIGITS = 6;

const offsetInMinutes = (sign = "+", hours = "0", minutes = "0") =>
  (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));

export const toUtcTimestamp = (value: string) => {
  const parts = ISO_TIMESTAMP_PARTS.exec(value);

  if (parts === null) {
    return value;
  }

  const [, year, month, day, hour, minute, second = "00", fraction = "", ...offset] = parts;
  const utc = new Date(0);

  utc.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  utc.setUTCHours(Number(hour), Number(minute) - offsetInMinutes(...offset));

  const fractionDigits = fraction.padEnd(FRACTION_DIGITS, "0").slice(0, FRACTION_DIGITS);

  return `${utc.toISOString().slice(0, 16)}:${second}.${fractionDigits}Z`;
};
