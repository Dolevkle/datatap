const PLAIN_DECIMAL = /^-?(\d+)(?:\.(\d+))?$/;

const MAX_EXACT_DIGITS = 15;

export const integerOf = (value: bigint): number | bigint =>
  value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;

export const decimalOf = (text: string): number | string => {
  const match = PLAIN_DECIMAL.exec(text);

  if (match === null) {
    return text;
  }

  const digits = `${match[1]}${match[2] ?? ""}`.replace(/^0+/, "");

  return digits.length <= MAX_EXACT_DIGITS ? Number(text) : text;
};

const TIMESTAMPTZ =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/;

export const isoTimestamptz = (text: string): string => {
  const match = TIMESTAMPTZ.exec(text);

  if (match === null) {
    return text;
  }

  const [, date, time, sign, hours, minutes = "00"] = match;

  return `${date}T${time}${sign === undefined ? "Z" : `${sign}${hours}:${minutes}`}`;
};
