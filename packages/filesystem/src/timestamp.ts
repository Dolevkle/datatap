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
  const instant = new Date(0);
  instant.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  instant.setUTCHours(Number(hour), Number(minute) - offset, Number(second));
  const millis = instant.getTime();

  return (
    BigInt(millis) * 1000n + BigInt(fraction.padEnd(MICROS_DIGITS, "0").slice(0, MICROS_DIGITS))
  );
};

const MICROS_PER_SECOND = 1_000_000n;

export const fromEpochMicros = (micros: bigint) => {
  const fraction = ((micros % MICROS_PER_SECOND) + MICROS_PER_SECOND) % MICROS_PER_SECOND;
  const seconds = (micros - fraction) / MICROS_PER_SECOND;
  const whole = new Date(Number(seconds) * 1000).toISOString().slice(0, 19);

  return `${whole}.${fraction.toString().padStart(MICROS_DIGITS, "0")}Z`;
};
