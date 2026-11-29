import type { DatabaseTable } from "@datatap/core";

import { RESERVED_WORDS } from "./reserved-words.ts";

const INVALID_CHARACTER = /[^A-Za-z0-9_$]/g;
const WORD_SEPARATOR = /[^A-Za-z0-9]+/;
const LEADING_DIGIT = /^\d/;

export interface TableNames {
  readonly table: DatabaseTable;
  readonly rowName: string;
}

const sortedTables = (tables: ReadonlyArray<DatabaseTable>) =>
  tables.toSorted((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)));

export const claim = (used: Set<string>, base: string, attempt = 1): string => {
  const candidate = attempt === 1 ? base : `${base}${attempt}`;

  if (used.has(candidate)) {
    return claim(used, base, attempt + 1);
  }

  used.add(candidate);

  return candidate;
};

export const identifierFor = (name: string) => {
  const cleaned = name.replaceAll(INVALID_CHARACTER, "_");
  const safe = cleaned === "" ? "table" : cleaned;
  const prefixed = LEADING_DIGIT.test(safe) ? `_${safe}` : safe;

  return RESERVED_WORDS.has(prefixed) ? `${prefixed}_` : prefixed;
};

const pascalCase = (name: string) => {
  const words = name
    .split(WORD_SEPARATOR)
    .filter((word) => word !== "")
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`);
  const joined = words.length === 0 ? "Table" : words.join("");

  return LEADING_DIGIT.test(joined) ? `_${joined}` : joined;
};

export const nameTables = (tables: ReadonlyArray<DatabaseTable>, used: Set<string>) =>
  sortedTables(tables).map((table): TableNames => ({
    table,
    rowName: claim(used, `${pascalCase(table.name)}Row`),
  }));
