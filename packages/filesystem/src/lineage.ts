export const ROW_COLUMN = "_datatap_file_row";

const ROW_DIGITS = 12;

export interface FileIdentity {
  readonly key: string;
  readonly lastModified: Date;
}

export const prefixOf = (file: FileIdentity) => `${file.lastModified.toISOString()}|${file.key}|`;

export const rowValue = (prefix: string, row: number) =>
  `${prefix}${String(row).padStart(ROW_DIGITS, "0")}`;

export const ceilingOf = (prefix: string) => rowValue(prefix, 10 ** ROW_DIGITS - 1);

export const byPrefix = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
