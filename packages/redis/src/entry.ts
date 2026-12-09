import type { Row } from "@datatap/core";

export type KeyPart = string | number | bigint | boolean;

export type KeyParts = ReadonlyArray<KeyPart | null | undefined>;

export interface Entry {
  readonly key: (row: Row) => KeyParts;
  readonly ttlMs?: number | undefined;
}

export const entry = (options: Entry): Entry => options;
