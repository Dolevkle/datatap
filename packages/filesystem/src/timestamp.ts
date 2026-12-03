const ISO_TIMESTAMP_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/i;

const MICROS_DIGITS = 6;

export const toEpochMicros = (value: string): bigint | undefined => {
  const parts = ISO_TIMESTAMP_PARTS.exec(value);

  if (parts === null) {
    return undefined;
  }

  const [
    ,
    year,
    month,
    day,
    hour,
    minute,
    second = "0",
    fraction = "",
    sign,
    offsetHours = "0",
    offsetMinutes = "0",
  ] = parts;
  const offset = (sign === "-" ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes));
  const millis = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute) - offset,
    Number(second),
  );

  return (
    BigInt(millis) * 1000n + BigInt(fraction.padEnd(MICROS_DIGITS, "0").slice(0, MICROS_DIGITS))
  );
};
