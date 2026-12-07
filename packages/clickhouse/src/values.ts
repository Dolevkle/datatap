import type { ColumnType, Row, TableSchema } from "@datatap/core";

export type EncodedRow = Readonly<Record<string, string | number | boolean | null>>;

const ISO_TIMESTAMP_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/i;

const FRACTION_DIGITS = 6;

export const toUtcTimestamp = (value: string) => {
  const parts = ISO_TIMESTAMP_PARTS.exec(value);

  if (parts === null) {
    return value;
  }

  const [, year, month, day, hour, minute, second = "00", fraction = "", sign, hours, minutes] =
    parts;
  const offset = (sign === "-" ? -1 : 1) * (Number(hours ?? 0) * 60 + Number(minutes ?? 0));
  const utc = new Date(0);

  utc.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  utc.setUTCHours(Number(hour), Number(minute) - offset);

  return `${utc.toISOString().slice(0, 16)}:${second}.${fraction.padEnd(FRACTION_DIGITS, "0").slice(0, FRACTION_DIGITS)}Z`;
};

export const encodeValue = (type: ColumnType, value: Row[string] | undefined) => {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (type === "double") {
    return String(value);
  }

  return type === "timestamp" && typeof value === "string" ? toUtcTimestamp(value) : value;
};

export const encodeRows = (
  table: TableSchema,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<EncodedRow> =>
  rows.map((row) =>
    Object.fromEntries(table.columns.map(({ name, type }) => [name, encodeValue(type, row[name])])),
  );
